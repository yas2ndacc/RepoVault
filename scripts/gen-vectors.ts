/** Writes packages/core/test/vectors/v1.json. Run only when the format intentionally changes. */
import { writeFileSync } from 'node:fs';
import { generateVectors } from '../packages/core/test/vectors/generate';

const out = new URL('../packages/core/test/vectors/v1.json', import.meta.url);
writeFileSync(out, `${JSON.stringify(await generateVectors(), null, 2)}\n`);
console.log(`wrote ${out.pathname}`);
