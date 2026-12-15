PYTHON ?= python3

.PHONY: run sidecar test check-leaks

run:  ## the studio (web UI + AI Producer); works standalone with no audio models
	$(PYTHON) server/studio_server.py

sidecar:  ## the audio host in front of ACE Music (stems, Lego, Repaint, Cover)
	$(PYTHON) server/sidecar.py

test:
	$(PYTHON) -m unittest discover -s tests -p "test_*.py"
	$(PYTHON) tests/compact_song_ir_test.py
	@if command -v node >/dev/null 2>&1; then node --test tests/*.test.mjs; fi

# No private paths, private IPs or em dashes in shipped code and config.
check-leaks:
	@! grep -rnIE '/Users/|/opt/homebrew|/home/[a-z]|\b100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]+\.[0-9]+|\b192\.168\.[0-9]+\.[0-9]+|\b10\.[0-9]+\.[0-9]+\.[0-9]+\b' \
		server workers tests .env.example .gitignore || (echo "private path or IP found" && false)
	@! grep -rnI $$'\xe2\x80\x94' server workers tests Makefile .env.example .gitignore || (echo "em dash found" && false)
	@echo "check-leaks: clean"
