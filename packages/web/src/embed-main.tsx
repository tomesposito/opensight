import { createRoot } from 'react-dom/client';
import { useEffect, useState } from 'react';
import type { RendererId } from '@opensight/embedding-sdk/renderer';
import { RendererContext } from './renderer.js';
import { VisualCard } from './VisualCard.js';
import type { FixtureVisual } from './model.js';
import { EmbedFrame } from './EmbedFrame.js';
import './style.css';
import './embed.css';

interface EmbedData { renderer?: RendererId; dashboardId: string; visualId?: string; title: string; parentOrigin: string; expiresAt: number; visuals: (FixtureVisual & { id: string; sheet: string })[] }
const data = JSON.parse(document.getElementById('opensight-embed-data')?.textContent ?? 'null') as EmbedData | null;
function EmbeddedDashboard({ data }: { data: EmbedData }) {
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    window.parent.postMessage({ type: 'opensight:ready', dashboardId: data.dashboardId, visualId: data.visualId }, data.parentOrigin);
    // Remove the bearer URL from frame history once loaded; requests are never made by this snapshot.
    window.history.replaceState(null, '', window.location.pathname);
    const timer = window.setTimeout(() => {
      setExpired(true);
      window.parent.postMessage({ type: 'opensight:expired', dashboardId: data.dashboardId, visualId: data.visualId }, data.parentOrigin);
    }, Math.max(0, data.expiresAt * 1000 - Date.now()));
    return () => window.clearTimeout(timer);
  }, [data]);
  if (expired) return <EmbedFrame state="expired" />;
  return <EmbedFrame state={data.visuals.length ? 'ready' : 'empty'} title={data.title}
    onHeight={height => window.parent.postMessage({ version: 1, type: 'opensight:height', dashboardId: data.dashboardId, visualId: data.visualId, height }, data.parentOrigin)}>
    <RendererContext.Provider value={data.renderer}><div className="dashboard-grid">{data.visuals.map(visual => <VisualCard key={visual.id} visual={visual} />)}</div></RendererContext.Provider>
  </EmbedFrame>;
}
const root = createRoot(document.getElementById('root')!);
root.render(data ? <EmbeddedDashboard data={data} /> : <EmbedFrame state="error" detail="Embed data is unavailable. Generate an embed URL through the hosted API." />);
