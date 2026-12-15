---
name: parody-cover
description: 1-to-1 lyric swaps and parody covers over reference audio - exact syllable counting per bar, stressed vowels matched to the original hooks, and audio_cover_strength tuning for Cover renders.
triggers: [parody, cover, lyrics swap, lyric swap, swap lyrics, rewrite lyrics, new lyrics, same melody, karaoke, weird al, re-imagine, reimagine, restyle, cover version, кавер, пароди, перепой, перепеть, новый текст, переписать текст, поменяй текст, слова на мелодию, тот же мотив, на ту же мелодию]
---
# Parody and cover (ACE-Step 1.5 Cover)

## Two kinds of job
1. Lyric swap / parody: same song, new words. Melody, structure and timing must survive. `create_cover` with `lyrics` and `strength` 0.68 to 0.78.
2. Genre re-imagination: same song, new style. `create_cover` with a new `caption`, `keep_lyrics: true`, `strength` 0.35 to 0.55.

Strength guide: 0.8 and above copies arrangement almost verbatim (new words may slur); 0.68 to 0.78 keeps melody and cadence while letting new vowels speak; 0.55 to 0.65 keeps melody with a fresh band; 0.35 to 0.55 restyles freely; below 0.35 drifts from the song.

## Syllable law
- Read the original lyrics first (`inspect_track`). Count syllables per line and per bar.
- Write each new line with the SAME syllable count, plus or minus 0. Contractions and elisions are how you fix a count.
- Keep line breaks and section tags ([verse], [chorus]) identical, one line per original line.
- Match stress: a stressed syllable in the original gets a stressed syllable in the new line. Long held notes get open vowels (a, o, ai), never a closed consonant cluster.
- Keep the hook word's vowel. If the original hook ends on "-ow", the parody hook ends on an "o" sound too.
- Rhyme where the original rhymes, same scheme (AABB stays AABB).

## Russian words over English songs (and back)
Russian words carry more syllables; use short words, drop filler particles, and put stress on the same beat. Check each line aloud at the song's tempo.

## Workflow
1. `inspect_track` the source, note BPM, key, structure, syllables per line.
2. Write the new lyrics as a table in your head: original line, count, new line, count.
3. Run:
```
{"action":"create_cover","track":"source title","caption":"same style as source, clear lead vocal","lyrics":"[verse]\n...","strength":0.72}
```
4. Excerpt test first for long songs: `start_sec` plus `duration` 30 to cover just the hook.
5. If words slur, lower strength by 0.04; if the melody drifts, raise it by 0.04.

## Genre re-imagination
```
{"action":"create_cover","track":"source title","caption":"1987 Soviet post-punk, chorus bass, LinnDrum, cold synth","keep_lyrics":true,"strength":0.45}
```
Describe the new band fully in the caption; the source supplies melody and form.

## Rules
- Never claim a parody keeps the artist's voice; the render sings with a new voice.
- Keep the caption in English even when lyrics are in Russian.
