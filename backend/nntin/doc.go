// Package nntin holds the acceptance tests for the NNTin fork's changes to the
// daemon: Authentik (OIDC) access tokens on the remote listener instead of the
// shared connection password. Nothing in this package applies to upstream
// agent-orchestrator.
//
// The tests live in package nntin_test and reach the daemon only through
// exported API (oidcauth, httpd.NewMobileLAN, controllers.IdentityController),
// so an upstream refactor of internals does not break them; a failure means the
// fork's behaviour changed. The exception is wiring_test.go, which reads source
// files to catch a merge that drops a fork hunk where no test seam exists.
//
// See docs/nntin/testing.md.
package nntin
