import type { PluginCatalog } from './plugin-catalog.js';
import { bt } from './i18n.js';

export type DeepStep = { id:string;name:string;state:'visited'|'limited'|'unavailable'|'manual'|'failed';message:string; samples:number };
export type NativeMenus = { state:'read'|'partial'|'permission-required'|'unavailable';labels:string[];unmatched:number;message:string };
export type DeepReport = { schema:1;scope?:'metadata'|'navigation';startedAt:string;finishedAt?:string;state:'running'|'complete'|'partial'|'cancelled'|'failed';steps:DeepStep[];plugins:PluginCatalog;nativeMenus:NativeMenus;restoration?:{routeRestored:boolean;editorsMatch:boolean;scrollRestored:number;userIntervened:boolean;message:string};notes:string[] };
export type DeepRestoration = NonNullable<DeepReport['restoration']>;

export function sanitizeNativeMenus(data: unknown, allowed: Set<string>): NativeMenus {
  const input = data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
  const states: ReadonlyArray<NativeMenus['state']> = ['read', 'partial', 'permission-required', 'unavailable'];
  const state = typeof input?.state === 'string' && (states as readonly string[]).includes(input.state)
    ? (input.state as NativeMenus['state'])
    : null;
  if (!state) return { state: 'unavailable', labels: [], unmatched: 0, message: bt('deep_scan.menu.unread') };
  const labels = (state === 'read' || state === 'partial')
    ? [...new Set<string>((Array.isArray(input?.labels) ? input.labels : []).filter((v: unknown): v is string => typeof v === 'string' && v.length <= 200 && allowed.has(v)).slice(0, 400))]
    : [];
  return { state, labels, unmatched: Math.max(0, Math.min(10000, Number(input?.unmatched) || 0)), message: ({ read: bt('deep_scan.menu.read'), partial: bt('deep_scan.menu.partial'), 'permission-required': bt('deep_scan.menu.permission_required'), unavailable: bt('deep_scan.menu.unavailable') })[state] };
}
export function deepMarkdown(report:DeepReport){
 const lines=[bt('deep_scan.md.title'),'',bt('deep_scan.md.started',{startedAt:report.startedAt}),bt('deep_scan.md.finished',{finishedAt:report.finishedAt??bt('deep_scan.md.in_progress')}),bt('deep_scan.md.status',{state:report.state}),'',bt('deep_scan.md.plugins_summary',{entries:report.plugins.entries.length,files:report.plugins.inspectedFiles}), bt('deep_scan.md.menus_summary',{message:report.nativeMenus.message,count:report.nativeMenus.labels.length}),'',bt('deep_scan.md.section_steps'),'', bt('deep_scan.md.table_header'),'| --- | --- | ---: | --- |'];
 const esc=(s:string)=>s.replace(/\\/g,'\\\\').replace(/[\[\]<>!*`_{}()#|]/g,'\\$&').replace(/\n/g,' ');for(const row of report.steps)lines.push(`| ${row.name} | ${row.state} | ${row.samples} | ${esc(row.message)} |`);
 lines.push('',bt('deep_scan.md.section_restoration'),'',report.restoration?.message??bt('deep_scan.md.restoration_unconfirmed'),'',bt('deep_scan.md.section_plugins'),'');
 for(const item of report.plugins.entries)lines.push(`### ${esc(item.name)}`,'',esc(item.description),bt('deep_scan.md.plugin_source',{source:item.source,state:item.truncated?bt('deep_scan.md.plugin_truncated'):bt('deep_scan.md.plugin_read')}),'');
 lines.push(bt('deep_scan.md.section_menus'),'',...report.nativeMenus.labels.map(v=>'- '+esc(v)),'',bt('deep_scan.md.section_notes'),'',...report.notes.map(v=>'- '+v));return lines.join('\n')+'\n';
}
