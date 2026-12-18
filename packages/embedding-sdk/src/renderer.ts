/** The only renderer setting sent to a visual surface. */
export type RendererId = 'echarts' | 'native' | 'external';

export const RENDERER_LICENSE_NOTICE = 'Enabling a third-party renderer such as Highcharts for hosted or customer-facing use may require an OEM license from the vendor. I attest that my organization holds a license covering this use.';

export interface RendererAttestation {
  attestedBy: string;
  attestedAt: string;
  notice: typeof RENDERER_LICENSE_NOTICE;
}
export type TenantRendererConfig =
  | { renderer: 'echarts'; attestation: null }
  | { renderer: 'native'; attestation: null }
  | { renderer: 'external'; attestation: RendererAttestation };
export interface RendererSettings {
  revision: number;
  config: TenantRendererConfig;
}
export type RendererUpdate =
  | { renderer: 'echarts' }
  | { renderer: 'native' }
  | { renderer: 'external'; acknowledgedNotice: typeof RENDERER_LICENSE_NOTICE };
