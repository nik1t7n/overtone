---
name: j-rock-anime
description: RADWIMPS and Makoto Shinkai style anime rock - syncopated piano arpeggios, maj7 to V to iii to vi motion, an octave lift into the chorus, driving eighth-note bass and snare builds.
triggers: [j-rock, jrock, j rock, anime, radwimps, shinkai, makoto shinkai, your name, kimi no na wa, weathering with you, suzume, yorushika, yoasobi, aimer, kenshi yonezu, japanese rock, аниме, радвимпс, синкай, шинкай, твоё имя, японский рок, джей-рок, джирок, ёасоби, ёрушика]
---
# J-rock anime (RADWIMPS / Shinkai)

## Sound
Bright, urgent, cinematic. A felt or grand piano carries syncopated arpeggios, a clean-to-crunchy guitar doubles the hook, live drums push eighth notes, strings swell only in the chorus. Tempo 150 to 190 BPM (or 75 to 95 felt in half-time), major keys with sharp-key brightness (E, Eb, Db, B).

## Harmony
- Core loop: IVmaj7 - V - iii7 - vi (in Eb: Abmaj7 - Bb - Gm7 - Cm). The "royal road" (Ojisan) progression.
- Verse alternative: vi - IV - V - I or I - V/vii - vi - iii - IV for a falling bass line.
- Pre-chorus: climb with IV - V - iii - vi - ii7 - V7sus4 - V7, one chord per two beats in the last bar.
- Borrow bVII or a V/vi (III7) once per section for the tear-jerk moment.

## Arrangement arc
- Intro 35: solo piano arpeggio, no drums or only a hat.
- Verse 60: piano plus eighth-note root bass, kick on 1 and 3, rim on 2 and 4.
- Pre 78: snare 8ths then 16ths across the last bar, bass climbs, crash on the downbeat.
- Chorus 95: melody up an octave (or a fourth), guitar power chords, strings pad, open hats.

## Accompaniment + Singing Melody (NEVER bare block chords alone!)
- Use `voicing: "anime_piano"` (flowing broken-tenth left hand + syncopated 3+3+2 right-hand shimmer) for the piano accompaniment bed, AND **always compose a real singing right-hand melody** (`upsert_layer` / `patch_section`) with a memorable 4-bar motif, breathing rests, anticipations on the "and of 4", and an octave lift + borrowed tear-jerk chord (`V/vi` or `IV -> iv`) in the Chorus!
```
{"op":"apply_chord_progression","layerId":"piano","sectionId":"verse","chords":["Abmaj7","Bb","Gm7","Cm7"],"voicing":"anime_piano","octave":4,"energy":62}
{"op":"apply_chord_progression","layerId":"piano","sectionId":"chorus","chords":["Abmaj7","Bb","G7/B","Cm7","Abmaj7","Abm6","Eb/G","Bb"],"voicing":"anime_piano","octave":4,"energy":92}
{"op":"apply_groove","layerId":"piano","humanizeMs":12,"strumMs":16}
{"op":"generate_bassline","layerId":"bass","chords":["Abmaj7","Bb","Gm7","Cm7"],"style":"eighth_rock","energy":80}
{"op":"generate_drum_groove","layerId":"drums","sectionId":"pre","style":"jrock","energy":78,"fill":true}
```
Bus: `{"op":"set_bus","warmth":26,"space":42,"glue":52,"sidechain":10}`. Pan guitar 25 left, strings 20 right.

## Melody rules
- Syncopate: push phrase starts to the "and" of 4 so lines tumble into the bar.
- Long climbing lines, peak note on beat 1 of chorus bar 3.
- Lyrics land on eighth notes, many syllables per bar, held vowel at phrase end.

## Studio render prompt recipe
"emotional Japanese anime rock, RADWIMPS style, bright felt piano arpeggios, chiming clean electric guitar doubling the hook, driving live drums with snare build, melodic picked bass, soaring string section in the chorus, cinematic, 170 BPM, Eb major"
Use `render_to_stems` for the full band once the piano and melody are written.
