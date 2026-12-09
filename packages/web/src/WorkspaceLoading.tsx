import { BrandMark } from './BrandMark.js';

export type WorkspaceStage = 'waking' | 'restoring' | 'loading-session';
const status: Record<WorkspaceStage, string> = {
  waking: 'Waking your workspace…',
  restoring: 'Restoring your sign-in…',
  'loading-session': 'Connecting to your workspace…',
};

export function WorkspaceLoading({ stage, cancel, explore }: { stage: WorkspaceStage; cancel(): void; explore(): void }) {
  return <div className="app-shell workspace-loading">
    <header className="app-header product-header">
      <span className="brand"><BrandMark size={22} /><span className="brand-wordmark">opensight</span></span>
    </header>
    <div className="product-navigation" aria-hidden="true">
      <div className="skeleton-rows">{[0, 1, 2, 3, 4].map(row => <span key={row} className="skeleton-shape skeleton-row" />)}</div>
    </div>
    <main>
      <h1 role="status">{status[stage]}</h1>
      <div className="workspace-loading-content" aria-hidden="true">
        <div className="skeleton-shape workspace-loading-banner" />
        <div className="collection-card skeleton-rows">
          <span className="skeleton-shape skeleton-row-head" /><span className="skeleton-shape skeleton-row" /><span className="skeleton-shape skeleton-row" />
        </div>
      </div>
      <nav aria-label="Startup options">
        {stage === 'waking' && <button type="button" onClick={cancel}>Cancel</button>}
        <button type="button" onClick={explore}>Explore sample data</button>
      </nav>
    </main>
  </div>;
}
