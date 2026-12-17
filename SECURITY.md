# Security Policy

This document describes how to report security vulnerabilities in the **Data Value Chain Tracker (DVCT)** and how they will be handled.

## Reporting a Vulnerability

> **Please do not report security vulnerabilities through public GitHub issues, discussions or pull requests.**

Please report vulnerabilities privately using [GitHub private vulnerability reporting](https://github.com/Prometheus-X-association/data-value-chain-tracker/security/advisories/new). This allows us to work with you on a coordinated disclosure.

To help us understand and resolve the issue, please include as much of the following information as possible:

- Type of vulnerability (for example injection, authentication bypass, signature verification flaw, smart contract issue)
- Affected component(s): core-api, core-frontend, incenti-trace, engine-test, incentive-api, incentive-frontend or the smart contracts
- Affected version(s) or commit(s)
- Full paths of the source file(s) related to the issue
- Location of the affected source code (tag, branch, commit or direct URL)
- Any special configuration required to reproduce the issue (for example environment variables or Docker Compose setup)
- Step-by-step instructions to reproduce the issue
- Impact of the issue, including how an attacker might exploit it
- Proof-of-concept or exploit code, if available
- Relevant log files, if available

## Response Targets

We aim to handle every report promptly and to keep the reporter informed throughout during the project maintenance period. We cannot guarantee fixed timeframes, as response times depend on the complexity of the issue and the available maintenance capacity of the project. The process is as follows:


*   **Acknowledgement:** We will confirm receipt of your report as soon as practical.
*   **Triage and severity assessment:** We will assess the impact and assign a severity level.
*   **Prioritisation:** Issues are addressed in order of severity, with Critical issues first, followed by High, Medium, and Low.
*   **Fix or mitigation:** We will work on a fix or mitigation and share progress with you, including any delays.
*   **Timing agreement:** Timelines for the fix and for public disclosure are agreed with the reporter on a case-by-case basis.


If a fix requires major changes to DVCT, we will inform you and agree on an appropriate timeline or mitigation before any public disclosure. Please also see [MAINTENANCE.md](/Prometheus-X-association/data-value-chain-tracker/blob/main/MAINTENANCE.md) for the scope of ongoing maintenance.

## Disclosure Policy

We follow a coordinated disclosure process. We kindly ask that you give us reasonable time to investigate and address the issue before sharing any details publicly. Once a fix or mitigation is available, we will agree on a disclosure date with you. The date is set case by case, based on the severity and complexity of the issue.

## Scope

**In scope:**

- Source code in this repository, including the backend services, frontends and smart contracts (`PTXToken`, `UseCaseContract`)
- Docker Compose configuration and deployment scripts provided in this repository
- Official documentation describing security-relevant behaviour (for example authentication, request signing and key management)

**Out of scope:**

- Vulnerabilities in third-party dependencies, including OpenZeppelin contracts; please report these to the respective upstream project
- Forks, modified versions or unofficial distributions of DVCT
- Third-party deployments, including their hosting, key management and wallet configuration
- The local development setup (for example the local Hardhat network and example configuration files), which is not intended for production use
- Social engineering, phishing or physical attacks
- Denial-of-service attacks

## Acknowledgements

We appreciate the efforts of everyone who helps keep DVCT secure. Reporters who follow this policy will be credited in the release notes of the fix, unless they prefer to remain anonymous.
