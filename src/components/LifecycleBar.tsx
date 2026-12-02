import React from 'react';
import { Check, ChevronLeft } from 'lucide-react';

export interface LifecycleStage {
  id: string;
  label: string;
  status: 'done' | 'current' | 'upcoming' | 'danger';
}

interface LifecycleBarProps {
  stages: LifecycleStage[];
  compact?: boolean;
  className?: string;
  ariaLabel?: string;
}

export const LifecycleBar: React.FC<LifecycleBarProps> = ({
  stages,
  compact = false,
  className = '',
  ariaLabel = 'Document lifecycle',
}) => {
  if (stages.length === 0) return null;

  return (
    <ol
      className={`no-scrollbar inline-flex max-w-full items-stretch overflow-x-auto rounded-xl border border-border bg-card ${className}`}
      aria-label={ariaLabel}
    >
      {stages.map((stage, idx) => {
        const isLast = idx === stages.length - 1;
        const isDone = stage.status === 'done';
        const isCurrent = stage.status === 'current';
        const isDanger = stage.status === 'danger';

        return (
          <li
            key={stage.id}
            aria-current={isCurrent ? 'step' : undefined}
            className="relative flex shrink-0 items-center"
          >
            <div
              className={`relative inline-flex items-center gap-1.5 whitespace-nowrap transition-colors duration-150 ${
                compact ? 'px-2.5 py-1 text-[11px]' : 'px-3.5 py-1.5 text-xs'
              } ${
                isDanger
                  ? 'bg-destructive/10 font-bold text-destructive dark:bg-destructive/25 dark:text-rose-300'
                  : isCurrent
                    ? 'bg-primary font-extrabold text-primary-foreground'
                    : isDone
                      ? 'bg-accent font-semibold text-accent-foreground'
                      : 'bg-transparent font-medium text-muted-foreground'
              }`}
            >
              {isDone && (
                <span
                  aria-hidden="true"
                  className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full bg-[#22c55e] text-white dark:bg-primary dark:text-primary-foreground"
                >
                  <Check className="h-2.5 w-2.5 stroke-[3]" aria-hidden="true" />
                </span>
              )}
              <span>{stage.label}</span>
            </div>

            {!isLast && (
              <span
                aria-hidden="true"
                className="flex h-full items-center bg-muted/70 px-0.5 text-muted-foreground/60"
              >
                <ChevronLeft className="h-3.5 w-3.5 ltr:rotate-180" aria-hidden="true" />
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
};
