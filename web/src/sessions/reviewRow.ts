// Reviews list rows (#88): "pdp#879 · kanishk" under the PR's title, and where the review stands on the right.
interface Draft { pr?: string; proposed?: boolean; posted?: unknown; rereview_head?: string; author?: string }
// One draft per PR of the ticket (#98); rows from before 11 Dec hold one draft object.
const parse = (json: string | null): Draft[] => { try { const v = json ? JSON.parse(json) as Draft | Draft[] : null; return !v ? [] : Array.isArray(v) ? v : [v]; } catch { return []; } };

/** "pdp#879 · kanishk" (the repo without its gokwik./.getkwik.co dressing). */
export function reviewMeta(json: string | null): string | null {
  const ds = parse(json);
  const prs = ds.flatMap((d) => { const m = d.pr?.match(/github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/); return m ? [`${m[1]}#${m[2]}`] : []; });
  if (!prs.length) return null;
  return `${prs.join(', ')}${ds[0].author ? ` · ${ds[0].author}` : ''}`;
}

/** Drafting → To post → Posted → New commits. */
export function reviewStage(json: string | null): string | null {
  const ds = parse(json);
  if (!ds.length) return null;
  if (ds.some((d) => d.posted && d.rereview_head)) return 'New commits';
  if (ds.every((d) => d.posted)) return 'Posted';
  const toPost = ds.filter((d) => d.proposed && !d.posted).length;
  return !toPost ? 'Drafting' : ds.length > 1 ? `${toPost} of ${ds.length} to post` : 'To post';
}
