# JellyPass 4.7.0 state store (test fixture)

The state store of JellyPass 4.7.0, the last release before the household country filter (#205), as that release
compiled it: `src/store.ts` and the two modules it imports, `src/kids-policy.ts` and `src/kids-restrictions.ts`, at
commit `1e698ba` (tag v4.7.0). They import only Node built-ins. `test/origin-filter.test.mjs` loads and saves state with
it, to prove that a build which knows nothing of `householdOriginFilters` keeps the map as it is. The test checks
these files' SHA-256 hashes, so they cannot change unnoticed. Never edit them.

| File | Source blob at 1e698ba |
| --- | --- |
| `store.js` | `src/store.ts` 7070c0394cf72b79b4fe030f1de7573cc645675f |
| `kids-policy.js` | `src/kids-policy.ts` 834f276335fbb4fee603ff78bb4fc8426dadf82e |
| `kids-restrictions.js` | `src/kids-restrictions.ts` 5ea1b9d89f4b1093d6877c9cf1b7a96f0f47a647 |

To rebuild them (TypeScript 5.9.3, the lockfile's; the output is the same every time):

```sh
tmp=$(mktemp -d) && trap 'rm -rf "$tmp"' EXIT
git archive 1e698ba src tsconfig.json package.json | tar -x -C "$tmp"
ln -s "$PWD/node_modules" "$tmp/node_modules"
(cd "$tmp" && ./node_modules/.bin/tsc -p tsconfig.json --outDir "$tmp/dist" --sourceMap false --declaration false --declarationMap false)
cp "$tmp"/dist/{store,kids-policy,kids-restrictions}.js test/fixtures/store-v4.7.0/
```
