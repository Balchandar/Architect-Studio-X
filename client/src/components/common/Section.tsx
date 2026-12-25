import { ChevronDown, ChevronRight } from 'lucide-react';
import clsx from 'clsx';
import { useState, type ReactNode } from 'react';

interface SectionProps {
  title: string;
  defaultOpen?: boolean;
  rightSlot?: ReactNode;
  children: ReactNode;
  className?: string;
  dense?: boolean;
  /** 'card': a grouped card (panel content). 'plain': ruled list row. */
  variant?: 'plain' | 'card';
  /** Optional count/summary shown next to the title when collapsed. */
  hint?: ReactNode;
}

export default function Section({
  title,
  defaultOpen = true,
  rightSlot,
  children,
  className,
  dense,
  variant = 'plain',
  hint,
}: SectionProps) {
  const [open, setOpen] = useState(defaultOpen);
  const isCard = variant === 'card';
  return (
    <div className={clsx(isCard ? 'card' : 'border-b border-line/70', className)}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={clsx(
          'w-full flex items-center justify-between gap-2 text-left rounded-lg',
          dense ? 'px-3 py-2' : 'px-3 py-2.5',
          isCard && 'hover:bg-bg-3/40 transition-colors',
        )}
      >
        <span className={isCard ? 'text-[12.5px] font-semibold text-ink-0' : 'section-title'}>{title}</span>
        <span className="flex items-center gap-1.5 text-ink-3">
          {!open && hint && <span className="text-[11px] text-ink-3">{hint}</span>}
          {rightSlot}
          {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        </span>
      </button>
      {open && <div className={clsx(dense ? 'px-3 pb-2.5' : 'px-3 pb-3')}>{children}</div>}
    </div>
  );
}
