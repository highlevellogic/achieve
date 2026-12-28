# Security policy

Achieve treats security as ongoing engineering work. We assess changes to request handling, resource routing, and application boundaries, maintain regression coverage, and review relevant dependency and runtime advisories. We use vulnerability reports to guide investigation, remediation, and maintenance.

## Supported versions

| npm package | Security maintenance |
| --- | --- |
| [achieve](https://www.npmjs.com/package/achieve) | Latest stable release, currently 3.1.10 |
| [achieve-http-server](https://www.npmjs.com/package/achieve-http-server) | Latest stable release, currently 3.1.10 |

Both packages distribute the same Achieve server implementation. Upgrade older releases to the latest stable release. Security fixes may be delivered in a new release.

## Node.js requirements

Achieve 3.1.10 declares Node.js 24 or later as its minimum runtime compatibility. For production, use a supported Node.js LTS release with current security patches. Check Node.js security advisories and apply updates to the runtime used by the deployed service, including container images and managed hosting environments. See the [Node.js release schedule](https://nodejs.org/en/about/previous-releases) and [security advisories](https://nodejs.org/en/blog/vulnerability).

## Reporting a vulnerability

Sign in to GitHub and select **Report a vulnerability** on the [Achieve Security Advisories page](https://github.com/highlevellogic/achieve/security/advisories) to send a private report. Keep vulnerability details out of public issues, discussions, and pull requests.

Include the affected package and version, Node.js version, operating system, and any relevant deployment configuration. Describe the affected component, observed behavior, possible impact, and the conditions needed to observe it. Share only the evidence needed to investigate and remove secrets, credentials, and personal data.

## Coordinated disclosure

Please give maintainers an opportunity to assess the report and coordinate remediation before public disclosure. Maintainers may use the private GitHub advisory to request clarification, collaborate on verification and fixes, and coordinate publication with affected parties. Where appropriate, an advisory can describe affected and fixed versions, available mitigations, and any credit the reporter agrees to receive.

## Security responsibilities

Achieve core is responsible for its HTTP request and response handling, routing and resource mapping, Servlet source protection, and the behavior of its documented controls.

Application developers own application authorization and authentication, input validation, handling of sensitive data, and the behavior and maintenance of application code and its dependencies. Servlets execute with the privileges of the hosting process.

Node.js and its bundled components supply the underlying HTTP, TLS, and filesystem primitives. Operating system and deployment administrators own runtime and OS patching, filesystem privileges and isolation, network exposure, TLS configuration, reverse-proxy policy, and operational resource limits. Review those controls as part of the complete deployment.

Treat the application directory, its ancestors, and the internal compression cache as trusted filesystem structures. Restrict changes to the service and trusted operators as appropriate, prevent untrusted users from modifying directory structure or retargeting links, and store user-controlled uploads outside the executable and static application tree.
