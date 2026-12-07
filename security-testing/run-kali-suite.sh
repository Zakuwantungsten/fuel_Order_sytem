#!/usr/bin/env bash
# =============================================================================
# Kali marquee-tool battery against the LOCAL isolated Fuel_Order target.
# Target: http://127.0.0.1:5000  (NEVER point this at the live site.)
# Every tool writes evidence into security-testing/scans/<timestamp>/.
# Tools that are missing or not applicable are skipped with a logged reason.
# Usage:  bash security-testing/run-kali-suite.sh
# =============================================================================
set -u
B="http://127.0.0.1:5000"
BASE="${B}/api/v1"
UA='Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0 Safari/537.36'
ROOT="$(cd "$(dirname "$0")" && pwd)"
TS="$(date +%Y%m%d-%H%M%S)"
OUT="${ROOT}/scans/${TS}"
mkdir -p "$OUT"
echo "[*] Output dir: $OUT"

have(){ command -v "$1" >/dev/null 2>&1; }
skip(){ echo "[-] SKIP $1: $2" | tee -a "$OUT/_skipped.txt"; }
hdr(){ echo; echo "==================== $1 ===================="; }

# --- target up? ---
if ! curl -s -m8 -o /dev/null "$B/api/health"; then
  echo "[!] Target not responding at $B — start the test backend first. Aborting."; exit 1
fi

# --- fresh super_admin token for AUTHENTICATED scanning ---
TOK="$(curl -s -m15 -A "$UA" -H 'Content-Type: application/json' -H 'Origin: http://127.0.0.1:3000' \
  -H 'X-Forwarded-Proto: https' -X POST "$BASE/auth/login" \
  --data '{"username":"superadmin","password":"Sectest#12345"}' \
  | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{console.log(JSON.parse(d).data.accessToken)}catch(e){console.log("")}})' 2>/dev/null)"
echo "[*] auth token length: ${#TOK}"
AUTH=(-H "Authorization: Bearer $TOK")

# =============================================================================
hdr "whatweb — tech fingerprint"
if have whatweb; then whatweb -a3 --user-agent "$UA" "$B" > "$OUT/whatweb.txt" 2>&1; echo "[+] $OUT/whatweb.txt"
else skip whatweb "not installed"; fi

hdr "wafw00f — WAF detection"
if have wafw00f; then wafw00f "$B" > "$OUT/wafw00f.txt" 2>&1; echo "[+] $OUT/wafw00f.txt"
else skip wafw00f "not installed"; fi

hdr "nmap — http NSE scripts (loopback)"
if have nmap; then
  nmap -sV -p5000 --script "http-headers,http-methods,http-security-headers,http-enum,http-cors,http-csrf,http-errors" \
    127.0.0.1 > "$OUT/nmap-http.txt" 2>&1; echo "[+] $OUT/nmap-http.txt"
else skip nmap "not installed"; fi

hdr "nikto — web server scan"
if have nikto; then nikto -h "$B" -useragent "$UA" -maxtime 180s -nointeractive -o "$OUT/nikto.txt" >/dev/null 2>&1; echo "[+] $OUT/nikto.txt"
else skip nikto "not installed"; fi

hdr "nuclei — templated vuln/exposure scan (updates templates first)"
if have nuclei; then
  nuclei -update-templates -silent >/dev/null 2>&1
  nuclei -u "$B" -H "User-Agent: $UA" -H "X-Forwarded-Proto: https" \
    -tags exposure,misconfig,cve,tech,headers,auth -severity low,medium,high,critical \
    -silent -nc -o "$OUT/nuclei.txt" 2>"$OUT/nuclei.err"; echo "[+] $OUT/nuclei.txt"
else skip nuclei "not installed"; fi

hdr "ffuf — content discovery under /api/v1 (authenticated)"
WL=/usr/share/wordlists/dirb/common.txt
[ -f "$WL" ] || WL=/usr/share/seclists/Discovery/Web-Content/common.txt
if have ffuf && [ -f "$WL" ]; then
  ffuf -u "$BASE/FUZZ" -w "$WL" -H "User-Agent: $UA" -H "X-Forwarded-Proto: https" "${AUTH[@]}" \
    -mc 200,201,204,301,302,401,403 -ac -t 40 -o "$OUT/ffuf.json" -of json >/dev/null 2>&1; echo "[+] $OUT/ffuf.json"
else skip ffuf "tool or wordlist missing ($WL)"; fi

hdr "gobuster — dir brute (unauth, maps the surface a stranger sees)"
if have gobuster && [ -f "$WL" ]; then
  gobuster dir -u "$B" -w "$WL" -a "$UA" -t 40 -q -s "200,204,301,302,307,401,403" -b "" \
    -o "$OUT/gobuster.txt" >/dev/null 2>&1; echo "[+] $OUT/gobuster.txt"
else skip gobuster "tool or wordlist missing"; fi

hdr "OWASP ZAP — headless API/active scan (Burp-equivalent, FOSS)"
ZAP=""; for c in "zaproxy" "/usr/share/zaproxy/zap.sh" "zap.sh"; do command -v "$c" >/dev/null 2>&1 && ZAP="$c" && break; [ -x "$c" ] && ZAP="$c" && break; done
if have zap-api-scan.py; then
  # Preferred: ZAP API-scan packaged script (needs the OpenAPI/endpoint list; we feed base URL)
  zap-api-scan.py -t "$B/api/health" -f openapi -r "$OUT/zap-report.html" >"$OUT/zap.log" 2>&1 || true
  echo "[+] $OUT/zap-report.html (see zap.log)"
elif [ -n "$ZAP" ]; then
  # Fallback: run ZAP in daemon mode + spider + active scan via its CLI
  "$ZAP" -cmd -quickurl "$B" -quickout "$OUT/zap-quick.xml" -quickprogress >"$OUT/zap.log" 2>&1 || true
  echo "[+] $OUT/zap-quick.xml (see zap.log)"
else skip ZAP "zaproxy/zap-api-scan.py not found"; fi

hdr "Metasploit — http auxiliary scanners"
if have msfconsole; then
  cat > "$OUT/msf.rc" <<RC
setg RHOSTS 127.0.0.1
setg RPORT 5000
setg SSL false
setg UserAgent ${UA}
use auxiliary/scanner/http/http_version
run
use auxiliary/scanner/http/options
run
use auxiliary/scanner/http/http_header
run
use auxiliary/scanner/http/dir_scanner
set DICTIONARY ${WL}
run
use auxiliary/scanner/http/robots_txt
run
exit
RC
  msfconsole -q -r "$OUT/msf.rc" > "$OUT/metasploit.txt" 2>&1; echo "[+] $OUT/metasploit.txt"
else skip metasploit "msfconsole not installed"; fi

hdr "sqlmap — SQLi probe on a GET endpoint"
if have sqlmap; then
  # NOTE: backend is MongoDB (NoSQL). sqlmap targets SQL engines, so a clean
  # 'not injectable' result here is the EXPECTED/correct outcome, recorded as evidence.
  sqlmap -u "$BASE/delivery-orders?limit=1&page=1" \
    --headers="Authorization: Bearer $TOK\nX-Forwarded-Proto: https\nUser-Agent: $UA" \
    --batch --level=2 --risk=2 --flush-session -o "$OUT/sqlmap" >"$OUT/sqlmap.txt" 2>&1; echo "[+] $OUT/sqlmap.txt"
else skip sqlmap "not installed"; fi

hdr "dalfox — XSS scan on a reflected param"
if have dalfox; then
  dalfox url "$BASE/delivery-orders?search=FUZZ" -H "Authorization: Bearer $TOK" \
    -H "X-Forwarded-Proto: https" --user-agent "$UA" --skip-bav -o "$OUT/dalfox.txt" >/dev/null 2>&1; echo "[+] $OUT/dalfox.txt"
else skip dalfox "not installed"; fi

hdr "commix — command-injection probe"
if have commix; then
  commix --url="$BASE/delivery-orders?search=INJECT" \
    --headers="Authorization: Bearer $TOK\nX-Forwarded-Proto: https\nUser-Agent: $UA" \
    --batch --level=2 >"$OUT/commix.txt" 2>&1; echo "[+] $OUT/commix.txt"
else skip commix "not installed"; fi

hdr "hydra — login brute (demonstrates lockout defense)"
if have hydra; then
  # Expect the account to LOCK after 3 tries (403) — proof the defense works.
  printf 'wrong1\nwrong2\nwrong3\nwrong4\nwrong5\n' > "$OUT/pw.lst"
  hydra -l superadmin -P "$OUT/pw.lst" -s 5000 -f \
    127.0.0.1 http-post-form \
    "/api/v1/auth/login:{\"username\"\:\"^USER^\"\,\"password\"\:\"^PASS^\"}:Invalid:H=Content-Type\: application/json:H=X-Forwarded-Proto\: https:H=User-Agent\: $UA" \
    > "$OUT/hydra.txt" 2>&1; echo "[+] $OUT/hydra.txt"
else skip hydra "not installed"; fi

# --- N/A tools, recorded for completeness ---
hdr "Not applicable to this target (recorded)"
{
  echo "wpscan     : target is not WordPress (custom Node/Express)."
  echo "testssl.sh : TLS is terminated at the edge (Cloudflare/nginx) in prod; local target is plain HTTP."
  echo "droopescan : not Drupal/Joomla."
  echo "sqlmap     : ran, but DB is MongoDB — SQLi is structurally N/A; see sqlmap.txt."
} | tee "$OUT/_not-applicable.txt"

hdr "DONE"
echo "All evidence in: $OUT"
ls -la "$OUT"
