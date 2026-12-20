import tungstackOnDark from '../assets/tungstack-logo-dark-bg.svg';
import tungstackOnLight from '../assets/tungstack-logo-light-bg.svg';

type Variant = 'glass' | 'inline' | 'pill';

/**
 * "Powered by Tungstack" badge.
 * - glass:  frosted pill for use over a photo (light logo on a dark glass pill).
 * - inline: quiet line for use on the page background; follows light/dark mode.
 * - pill:   outline pill on a light background (mobile sign-in sheet).
 */
const PoweredByTungstack = ({ variant = 'inline', className = '' }: { variant?: Variant; className?: string }) => {
  if (variant === 'pill') {
    return (
      <div className={`flex justify-center ${className}`}>
        <div className="inline-flex h-[34px] items-center gap-2 rounded-full border border-[#23272F]/45 px-[15px]">
          <span className="text-xs text-[#5B6573]">Powered by</span>
          <img src={tungstackOnLight} alt="Tungstack" className="h-[19px] w-auto" draggable={false} />
        </div>
      </div>
    );
  }
  if (variant === 'glass') {
    return (
      <div
        className={`inline-flex h-[52px] items-center gap-3 rounded-full border border-white/35 bg-[#14171C]/35 px-6 shadow-lg backdrop-blur-md ${className}`}
      >
        <span className="text-sm text-white/85">Powered by</span>
        <img src={tungstackOnDark} alt="Tungstack" className="h-[26px] w-auto" draggable={false} />
      </div>
    );
  }
  return (
    <div className={`flex items-center justify-center gap-2 ${className}`}>
      <span className="text-xs text-slate-500 dark:text-gray-400">Powered by</span>
      <img src={tungstackOnLight} alt="Tungstack" className="h-[18px] w-auto dark:hidden" draggable={false} />
      <img src={tungstackOnDark} alt="Tungstack" className="hidden h-[18px] w-auto dark:block" draggable={false} />
    </div>
  );
};

export default PoweredByTungstack;
