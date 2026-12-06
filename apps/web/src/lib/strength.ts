/** Lazy-loaded passphrase strength (zxcvbn-ts dictionaries are large; kept out of the main bundle). */
export type Strength = { score: 0 | 1 | 2 | 3 | 4; warning: string; suggestions: string[] };

let checker: Promise<(pw: string, inputs: string[]) => Strength> | null = null;

function load() {
  checker ??= (async () => {
    const [{ ZxcvbnFactory }, common, en] = await Promise.all([
      import('@zxcvbn-ts/core'),
      import('@zxcvbn-ts/language-common'),
      import('@zxcvbn-ts/language-en'),
    ]);
    const z = new ZxcvbnFactory({
      translations: en.translations,
      graphs: common.adjacencyGraphs,
      dictionary: { ...common.dictionary, ...en.dictionary },
    });
    return (pw: string, inputs: string[]) => {
      const r = z.check(pw, inputs);
      return {
        score: r.score,
        warning: r.feedback.warning ?? '',
        suggestions: r.feedback.suggestions,
      };
    };
  })();
  return checker;
}

/** SPEC §4.3: setup requires score ≥ 3. `inputs` (e.g. the GitHub login) count as weak words. */
export async function checkStrength(pw: string, inputs: string[] = []): Promise<Strength> {
  return (await load())(pw, inputs);
}
