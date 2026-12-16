import unittest
from server import claude_voice


class TestClaudeVoiceVTScreen(unittest.TestCase):
    def test_prompt_extracts_non_faint_utf8_and_skips_placeholder(self):
        vt = claude_voice.VTScreen(rows=10, cols=80)
        # Draw prompt with faint placeholder, then overwrite with real Russian dictation, then rule below
        vt.feed("\u276f \x1b[2mTry typing something...\x1b[22m\r\n\u2500\u2500\u2500\u2500\r\n".encode("utf-8"))
        self.assertEqual(vt.prompt_text(), "")

        # Move back to row 1 col 3 and clear to end of line, write spoken Russian text
        vt.feed("\x1b[1;3H\x1b[KСделай барабаны помягче в припеве".encode("utf-8"))
        self.assertEqual(vt.prompt_text(), "Сделай барабаны помягче в припеве")
        self.assertEqual(claude_voice.heard("\u2581"), "")
        self.assertEqual(claude_voice.heard("\u2585 Привет бро"), "Привет бро")

    def test_terminal_queries_reply_for_ink(self):
        vt = claude_voice.VTScreen(rows=10, cols=80)
        replies = vt.feed(b"\x1b[>0q\x1b[?u\x1b[c\x1b[6n")
        self.assertIn("\x1bP>|xterm(388)\x1b\\", replies)
        self.assertIn("\x1b[?0u", replies)
        self.assertIn("\x1b[?62;22c", replies)
        self.assertIn("\x1b[1;1R", replies)

    def test_voice_info_shape(self):
        info = claude_voice.voice_info()
        self.assertIn("available", info)
        self.assertIn("engine", info)


if __name__ == "__main__":
    unittest.main()
