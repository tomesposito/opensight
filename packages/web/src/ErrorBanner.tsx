import { createContext, useContext, useEffect, type ReactNode } from 'react';

export interface Reporting {
  automatic: boolean;
  configure(enabled: boolean): Promise<void>;
  open(code: string): void;
  banner(code: string): void;
}
export const ReportingContext = createContext<Reporting | undefined>(undefined);

export function ReportProblem({ code = 'MANUAL_REPORT' }: { code?: string }) {
  const reporting = useContext(ReportingContext);
  if (!reporting) return null;
  return <button type="button" className="report-problem" aria-haspopup="dialog" onClick={event => {
    const menu = event.currentTarget.closest<HTMLDetailsElement>('details.account-menu');
    if (menu) { menu.open = false; menu.querySelector('summary')?.focus(); }
    reporting.open(code);
  }}>Report a problem</button>;
}

/** Keep the original alert markup outside hosted workspaces. Only a code
 * reaches the reporting hook, never the banner text or its children. */
export function ErrorBanner({ as: Tag = 'p', className, children }: {
  as?: 'p' | 'div' | 'span'; className?: string; children: ReactNode;
}) {
  const reporting = useContext(ReportingContext);
  const code = typeof children === 'string' ? /^(?:ApiError: )?([A-Z_]+):/.exec(children)?.[1] ?? 'UI_ERROR' : 'UI_ERROR';
  useEffect(() => { reporting?.banner(code); }, [reporting, code]);
  if (!reporting) return <Tag role="alert" className={className}>{children}</Tag>;
  return <Tag role="alert" className={className}>{children}<ReportProblem code={code} /></Tag>;
}
