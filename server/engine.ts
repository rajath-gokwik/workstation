import { Investigator } from './investigator.ts';
import type { Ctx } from './runs.ts';
import { Watcher } from './watcher.ts';
import { Wrapup } from './wrapup.ts';

export interface Engine { investigator: Investigator; watcher: Watcher; wrapup: Wrapup }

export function createEngine(ctx: Ctx): Engine {
  let watcher: Watcher;
  const investigator = new Investigator(ctx, (reason) => watcher.pause(reason));
  watcher = new Watcher(ctx, investigator);
  const wrapup = new Wrapup(ctx);
  ctx.store.afterTransition = (row, from) => wrapup.onTransition(row, from); // every path into `done`
  return { investigator, watcher, wrapup };
}
