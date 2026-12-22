# Engineering minimalism

Before adding code, ask in order:
1. Can removing obsolete behavior or correcting an existing implementation solve the problem?
2. Can an existing component, function, standard library, query, or dependency satisfy the contract?
3. Can a small local implementation express the behavior clearly?
4. Is a new abstraction or dependency justified by a concrete present requirement?

Preserve explicit requirements and failure behavior. "Fewer lines" is not an objective by itself: do not compress clear code into clever expressions, omit tests, remove important validation, or degrade accessibility. Prefer an understandable implementation with explicit ownership and errors.

Justify new dependencies by capability, maintenance/security costs, licensing, transitive dependencies, and alternatives. Follow existing lockfile conventions.

Only extract an abstraction if it has a demonstrated responsibility or reduces actual duplication without hiding meaningful differences. Do not invent extension points, generic factories, compatibility layers, or new infrastructure for imagined future use.

Examples:
- Reuse a repository's date input when it meets the actual accessibility and UX requirements; do not build a calendar for convenience.
- Correct a broken API validation path and add its regression test; do not replace the HTTP framework.
- Remove a truly redundant helper if no supported caller needs it. Preserve an externally used contract unless a migration is authorized.
