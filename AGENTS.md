# AGENTS.md

- Make the smallest change that meets the requested contract. Keep facts and state in the layer that owns them. Preserve behavior outside the task.
- Keep settled design rationale and public contracts in Git. Keep deliberation, working notes, and private material local.
- Choose verification by the risk of the change and report what ran and what did not. Use the [test map](docs/code-map-testing.md#choose-the-verification-by-risk) for unfamiliar areas.
- Review normal reversible changes through a pull request. Ask the owner before overwriting other work, deleting non-Git data, rewriting published history, opening upstream items, or publishing a release.
