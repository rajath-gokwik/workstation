// Notes → Send to session: the sessions you'd actually send to (#86: the menu listed 139 stopped sessions of closed issues).
interface T { id: number; slug: string; pinned: number; owner_type: string | null; done: number; command: string; status: string }

const stopped = (t: T) => t.status === 'stopped' || t.status === 'exited';

/** The Maintainer, your tasks and reviews that aren't done, and issue sessions still running; running ones first. */
export function sendTargets<X extends T>(all: X[]): X[] {
  const ok = all.filter((t) => t.command !== 'shell' && !t.done && !/^(pm-pass|walkthrough)-/.test(t.slug)
    && (t.pinned || !t.owner_type || !stopped(t)));
  return ok.sort((a, b) => b.pinned - a.pinned || Number(stopped(a)) - Number(stopped(b)));
}
