import { useEffect, useState } from 'react';
import { BrandMark } from './BrandMark.js';
import { OEntry } from './OEntry.js';
import { emptyDraft } from './authoring.js';
import { routeHash } from './app-navigation.js';
import { tourOrders } from './tour-orders.js';

/** A disposable AI Assistant session with no editor, storage or hosted client. */
export function TourOrdersSample() {
  const [session, setSession] = useState(0);
  useEffect(() => { if (typeof document !== 'undefined') document.title = 'AI Assistant · Orders tour sample · OpenSight'; }, []);
  return <div className="tour-sample">
    <header className="product-header">
      <span className="brand"><BrandMark size={22} /><span className="brand-wordmark">opensight</span></span>
      <a href={routeHash({ page: 'home' })}>Leave sample</a>
    </header>
    <main>
      <div className="tour-sample-actions">
        <strong>AI Assistant · Orders tour sample</strong>
        <button type="button" onClick={() => setSession(n => n + 1)}>Reset sample</button>
      </div>
      <h1>Which region led in revenue?</h1>
      <p>Run the question on the tour’s synthetic orders. Open <strong>View data</strong> to check the totals in USD, or try “revenue by category”.</p>
      <OEntry key={session} initialQuestion="revenue by region" draft={{ ...emptyDraft(), dataset: tourOrders.dataset }} client={tourOrders} />
      <p>The tour uses simulated AI responses. AI dashboard generation and publishing require a hosted workspace.</p>
    </main>
  </div>;
}
