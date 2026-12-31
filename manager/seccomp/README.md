`browser.json` is Docker's default seccomp profile ([moby/profiles](https://github.com/moby/profiles) seccomp v0.3.0, Apache-2.0, see `LICENSE`) with two rules added at the end, for Chrome's sandbox:

- `clone` and `unshare` may create user, PID and network namespaces, but no other kind.
- `chroot` is allowed. It still needs a capability, which Chrome only has inside its own user namespace.

To update it, take the new `default.json` and add the two rules again.
