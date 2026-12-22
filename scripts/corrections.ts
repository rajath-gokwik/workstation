// Prints Rajath's own corrections since a date (default 14 days), for MAINTENANCE.md step "Personal layer".
// node --import tsx scripts/corrections.ts [YYYY-MM-DD]
import { findCorrections } from '../server/corrections.ts';

const since = process.argv[2] ? Date.parse(process.argv[2]) : Date.now() - 14 * 86_400_000;
for (const c of findCorrections(since)) console.log(`${c.at.slice(0, 10)}  ${c.folder.replace(/^-Users-[^-]+-/, '')}  ${c.text.replace(/\s+/g, ' ')}`);
