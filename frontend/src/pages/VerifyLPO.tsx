import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Check, AlertTriangle, WifiOff, X } from 'lucide-react';
import { checkLPOCode, type LPOCheckDetails, type LPOCheckResult } from '../services/lpoVerification';

const fmtDate = (iso: string) => {
  const [y, m, d] = iso.slice(0, 10).split('-');
  return d ? `${d}/${m}/${y}` : iso;
};
const fmtDateTime = (iso: string) => {
  const d = new Date(iso);
  return `${d.toLocaleDateString('en-GB')} at ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
};
const fmtLiters = (n: number) => `${n.toLocaleString('en-US')} L`;
const fmtMoney = (n: number, currency: 'USD' | 'TZS') =>
  currency === 'USD'
    ? `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : `TZS ${n.toLocaleString('en-US')}`;

const GREEN = 'bg-[#0b6b3a]';
const AMBER = 'bg-[#8a4b00]';
const RED = 'bg-[#a11616]';
const SLATE = 'bg-[#30363d]';

function Layout({ tone, icon, title, text, children }: {
  tone: string; icon?: ReactNode; title: string; text: string; children?: ReactNode;
}) {
  return (
    <main className="min-h-screen bg-white text-[#111]">
      <header className={`${tone} text-white`}>
        <div className="mx-auto max-w-lg px-6 pb-7 pt-6" role="status">
          <p className="text-sm font-semibold">Tahmeed fuel order check</p>
          {icon && <div className="-ml-1 mt-3" aria-hidden="true">{icon}</div>}
          <h1 className="mt-3 text-3xl font-extrabold leading-tight tracking-tight">{title}</h1>
          <p className="mt-3 text-base font-medium">{text}</p>
        </div>
      </header>
      <div className="mx-auto max-w-lg px-6 py-6">{children}</div>
    </main>
  );
}

const iconProps = { size: 52, strokeWidth: 3 };
const primaryButton =
  'flex h-[52px] w-full items-center justify-center rounded-lg bg-[#111] px-4 text-base font-bold text-white hover:bg-[#333] focus:outline-none focus-visible:ring-4 focus-visible:ring-[#7aa7ff]';

function CodeForm() {
  const navigate = useNavigate();
  const [value, setValue] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const code = value.replace(/[^0-9a-z]/gi, '');
    if (code) navigate(`/v/${code}`);
  };
  return (
    <form onSubmit={submit}>
      <label htmlFor="lpo-code" className="block text-base font-bold">Code on the LPO</label>
      <input
        id="lpo-code"
        value={value}
        onChange={(e) => setValue(e.target.value.toUpperCase())}
        placeholder="XXXX-XXXX-XXXX"
        autoComplete="off"
        autoCapitalize="characters"
        spellCheck={false}
        maxLength={20}
        className="mb-4 mt-2 h-14 w-full rounded-lg border-2 border-[#8a9099] bg-white px-4 font-mono text-xl font-bold tracking-wider text-[#111] placeholder:text-[#6b7280] focus:border-[#111] focus:outline-none"
      />
      <button type="submit" className={primaryButton} disabled={!value.trim()}>Check LPO</button>
    </form>
  );
}

function CallButton({ phone }: { phone: string }) {
  if (!phone) return null;
  return (
    <a href={`tel:${phone.replace(/[^+\d]/g, '')}`} className={`${primaryButton} mt-6`}>
      Call Tahmeed {phone}
    </a>
  );
}

function Details({ result }: { result: LPOCheckDetails }) {
  const { status, printed } = result;
  const amended = status === 'amended';
  const struck = 'text-sm font-medium text-[#555b63] line-through';
  return (
    <>
      <div className="flex items-end justify-between gap-4">
        <div>
          <h2 className="text-2xl font-extrabold">LPO {result.lpoNo}</h2>
          <p className="text-[15px] text-[#3c4148]">
            {amended && printed.station.toUpperCase() !== result.station.toUpperCase() && (
              <span className={`${struck} mr-2`}>{printed.station}</span>
            )}
            {result.station}
          </p>
        </div>
        <p className="text-right text-[15px] text-[#3c4148]">
          {amended && printed.date !== result.date && (
            <span className={`${struck} mr-2`}>{fmtDate(printed.date)}</span>
          )}
          {fmtDate(result.date)}
        </p>
      </div>

      <ul className="mt-3">
        {result.rows.map((row, i) => {
          const cancelled = row.status === 'cancelled';
          return (
            <li key={i} className="grid grid-cols-[1fr_auto] items-center gap-4 border-b border-[#dcdfe3] py-2.5">
              <div>
                <p className={`text-[17px] font-bold ${cancelled ? 'text-[#555b63] line-through' : ''}`}>{row.truckNo}</p>
                <p className="text-[13px] text-[#555b63]">
                  DO {row.doNo}
                  {row.status === 'added' && ' · Not on the paper'}
                </p>
              </div>
              <p className="text-right text-[17px] font-bold">
                {row.status === 'changed' && row.printedLiters !== null && (
                  <span className={`${struck} mr-2`}>{fmtLiters(row.printedLiters)}</span>
                )}
                <span className={cancelled ? 'text-[#a11616]' : row.status === 'same' ? '' : 'text-[#8a4b00]'}>
                  {cancelled ? 'Cancelled' : fmtLiters(row.liters)}
                </span>
              </p>
            </li>
          );
        })}
      </ul>

      {status !== 'cancelled' && (
        <div className="flex justify-between gap-4 pt-3 text-[17px] font-extrabold">
          <span>Total</span>
          <span className="text-right">
            {fmtLiters(result.totalLiters)}{' '}
            <span className="ml-1 font-medium text-[#555b63]">{fmtMoney(result.totalAmount, result.currency)}</span>
          </span>
        </div>
      )}
      <CallButton phone={result.contactPhone} />
      <p className="mt-8 text-[13px] leading-relaxed text-[#555b63]">
        Code {result.displayCode}<br />Checked {fmtDateTime(result.checkedAt)}
      </p>
    </>
  );
}

/** Public page behind the QR code on LPOs (/v/:code) and the typed-code form (/verify). */
export default function VerifyLPO() {
  const { code } = useParams();
  const [result, setResult] = useState<LPOCheckResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    document.title = 'Check an LPO | Tahmeed';
    if (!code) return;
    let stale = false;
    setResult(null);
    setFailed(false);
    checkLPOCode(code)
      .then((r) => { if (!stale) setResult(r); })
      .catch(() => { if (!stale) setFailed(true); });
    return () => { stale = true; };
  }, [code, attempt]);

  if (!code) {
    return (
      <Layout tone={SLATE} title="Check an LPO" text="Enter the 12-character code printed at the bottom of the page.">
        <CodeForm />
      </Layout>
    );
  }
  // A failed request says nothing about the paper, so never show it as a forgery
  if (failed) {
    return (
      <Layout tone={SLATE} icon={<WifiOff {...iconProps} />} title="Could not check this LPO" text="This does not mean the LPO is fake. Do not supply until the check works.">
        <button type="button" onClick={retry} className={primaryButton}>Try again</button>
      </Layout>
    );
  }
  if (!result) {
    return <Layout tone={SLATE} title="Checking…" text="Looking up this LPO in the Tahmeed system." />;
  }

  switch (result.status) {
    case 'genuine':
      return (
        <Layout tone={GREEN} icon={<Check {...iconProps} />} title="Issued by Tahmeed" text="Now compare. Every truck and liter below must match the paper.">
          <Details result={result} />
        </Layout>
      );
    case 'amended':
      return (
        <Layout tone={AMBER} icon={<AlertTriangle {...iconProps} />} title="Changed after printing" text="The paper is out of date. Supply only the liters shown here.">
          <Details result={result} />
        </Layout>
      );
    case 'cancelled':
      return (
        <Layout tone={RED} icon={<X {...iconProps} />} title="Cancelled. Do not supply." text={`Tahmeed issued this LPO, then cancelled it${result.cancelledAt ? ` on ${fmtDate(result.cancelledAt)}` : ''}.`}>
          <Details result={result} />
        </Layout>
      );
    default:
      return (
        <Layout tone={RED} icon={<X {...iconProps} />} title="Not a Tahmeed LPO. Do not supply." text="This code does not exist in the fuel order system.">
          <h2 className="text-xl font-extrabold">What to do</h2>
          <ol className="mb-8 mt-3 list-decimal space-y-2.5 pl-6 text-base">
            <li>If you typed the code, check it against the paper and try again below.</li>
            <li>Keep the paper or a photo of it.</li>
            <li>Call the logistics department before any fuel leaves the pump.</li>
          </ol>
          <CodeForm key={code} />
          <CallButton phone={result.contactPhone} />
        </Layout>
      );
  }
}
