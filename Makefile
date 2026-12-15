# sagent for GNU Screen and Node.js
.SILENT:
PREFIX ?= $(HOME)/bin
OUT ?= dist

help:
	echo "make install      install sagent and its commands under PREFIX"
	echo "make deploy HOSTS='a b'  install under ~/bin on each host over SSH"
	echo "make diff         list files that differ from the installed package"
	echo "make test         run offline tests without profiles or API keys"
	echo "make package-acp  build the ACP package in OUT"
	echo "make test-resume  live stop/resume check (starts real agents)"

install: lint
	node install.mjs install "$(PREFIX)"

deploy: lint
	node install.mjs deploy $(HOSTS)

diff:
	node install.mjs diff "$(PREFIX)"

test: lint
	node --test tests/*.test.js

package-acp: test
	node package-acp.mjs "$(OUT)" "$(ARCHIVE_URL)"

lint:
	set -e; for f in bin/* core/*.js *.mjs tests/*.js tests/*.mjs; do \
		if test -f "$$f" && test "$$f" != bin/package.json; then node --check "$$f"; fi; \
	done

test-resume:
	set -e; for p in scodex sclaude sgrok; do echo "== $$p"; SAGENT_BIN="$(PREFIX)" node tests/resume.mjs $$p; done
