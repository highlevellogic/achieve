# Contributing to Achieve

Bug reports, feature suggestions, documentation improvements, and code contributions are welcome. A clear description of a problem or a small reproducible example is a useful contribution on its own.

## Discuss a change

- Search [GitHub Issues](https://github.com/highlevellogic/achieve/issues) for an existing discussion. Use the issue templates to report a bug, suggest a feature, or ask a question.
- For substantial changes, open or join an issue before implementation. Describe the problem, who it affects, and the expected behavior. Discuss trade-offs if the proposal changes public APIs, routing, runtime dependencies, or the server architecture.
- For a focused fix or documentation correction, a pull request with a brief explanation is welcome.
- Report potential vulnerabilities privately using [the security policy](SECURITY.md).

## Develop and test

Use Node.js 24.x for local development to match the main CI workflow. From the repository root, install the locked development dependencies and run validation:

```sh
npm ci
npm run validate
```

`npm run validate` checks the syntax of `achieve.js` and runs the regression verifiers. Use `npm test` to run the verifier suite by itself. GitHub Actions runs validation on Windows and Ubuntu. If a local check is skipped or cannot run, note the environment and reason in your pull request.

Keep changes focused. For behavior changes, add or update regression coverage and describe any compatibility implications. Preserve Achieve's ready-to-use HTTP server model, application-space routing, JavaScript Servlet entry points, and zero runtime dependencies. Favor simple designs that preserve correctness, standards compliance, security, reliability, and performance. If your change affects HTTP behavior, cite the applicable standard where helpful. For performance claims, include the workload, environment, and comparison baseline. See the [benchmarking guidance](docs/engineering/benchmarking.md).

Update relevant examples or documentation when behavior changes. For coding agents working in this repository, follow [AGENTS.md](AGENTS.md).
