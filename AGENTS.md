# Repository rules

- Keep code, documentation, and metadata current-state only. Do not describe earlier designs or
  migrations.
- Avoid code comments unless they record something non-obvious that the code cannot express.
- Pin every dependency, GitHub Action, and pre-commit hook to an exact version or full commit SHA.
- Run `pre-commit run --all-files` before committing. Never bypass hooks with `--no-verify` or
  `SKIP`.
- Keep contribution metadata attribution-neutral: branch names, commit messages, trailers, and pull
  requests must not credit or name a generative assistant.
