Coding Fleet now ships as one portable TypeScript archive for macOS and Linux. Requires Node.js 24+, Git, curl and tar. No npm package or background service is required.

```sh
curl -fsSL https://github.com/gtchaos/coding-fleet/releases/latest/download/install.sh | sh
fleet --version
fleet doctor
```

For existing release installations run `fleet update`. The installer verifies the SHA-256 digest and switches the active release only after a successful startup check. Source checkouts are left untouched.

This preview includes cross-provider handoff, login-aware session recovery, verification repair and opt-in Antigravity ACP support. See the [README](https://github.com/gtchaos/coding-fleet#readme) for details.
