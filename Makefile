PYTHON ?= python3

SOUNDFONT_URL ?= https://raw.githubusercontent.com/mrbumpy409/GeneralUser-GS/main/GeneralUser-GS.sf2
SOUNDFONT_DIR ?= data/soundfonts

.PHONY: run sidecar soundfont setup-deconstruct test check-leaks

run:  ## the studio (web UI + AI Producer); works standalone with no audio models
	$(PYTHON) server/studio_server.py

sidecar:  ## the audio host in front of ACE Music (stems, Lego, Repaint, Cover)
	$(PYTHON) server/sidecar.py

setup-deconstruct:  ## Python env + weights for Deconstruct (music reverse-engineering) on the sidecar host
	$(PYTHON) scripts/setup_deconstruct.py

# GeneralUser GS 2.0 by S. Christian Collins (free, about 31 MB): the studio's General MIDI instruments,
# served at /api/soundfont. Skipped when already present; a partial download never replaces a good file.
soundfont:
	@mkdir -p $(SOUNDFONT_DIR)
	@if [ -s $(SOUNDFONT_DIR)/GeneralUser-GS.sf2 ]; then echo "soundfont: $(SOUNDFONT_DIR)/GeneralUser-GS.sf2 already there"; else \
		curl -fL --retry 3 --progress-bar -o $(SOUNDFONT_DIR)/GeneralUser-GS.sf2.part "$(SOUNDFONT_URL)" && \
		[ "$$(head -c 4 $(SOUNDFONT_DIR)/GeneralUser-GS.sf2.part)" = "RIFF" ] && \
		mv $(SOUNDFONT_DIR)/GeneralUser-GS.sf2.part $(SOUNDFONT_DIR)/GeneralUser-GS.sf2 && \
		echo "soundfont: $$(wc -c < $(SOUNDFONT_DIR)/GeneralUser-GS.sf2) bytes in $(SOUNDFONT_DIR)/GeneralUser-GS.sf2" || \
		{ rm -f $(SOUNDFONT_DIR)/GeneralUser-GS.sf2.part; echo "soundfont: download failed"; false; }; fi

test:
	$(PYTHON) -m unittest discover -s tests -p "test_*.py"
	$(PYTHON) tests/compact_song_ir_test.py
	@if command -v node >/dev/null 2>&1; then node --test tests/*.test.mjs; fi

# No private paths, private IPs or em dashes in shipped code and config.
check-leaks:
	@! grep -rnIE '/Users/|/opt/homebrew|/home/[a-z]|\b100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]+\.[0-9]+|\b192\.168\.[0-9]+\.[0-9]+|\b10\.[0-9]+\.[0-9]+\.[0-9]+\b' \
		server workers tests skills .env.example .gitignore || (echo "private path or IP found" && false)
	@! grep -rnI $$'\xe2\x80\x94' server workers tests skills Makefile .env.example .gitignore || (echo "em dash found" && false)
	@echo "check-leaks: clean"
