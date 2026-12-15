// Melody moods for Generate Melody, in clean English matching the music model's native prompt space.
export const MELODY_MOODS = [
  { label: "Bright", phrase: "Bright hopeful piano melody, gentle and singable" },
  { label: "Melancholic", phrase: "Melancholic minor-key piano melody, slow and tender" },
  { label: "Upbeat", phrase: "Catchy upbeat dance melody, syncopated synth lead hook" },
  { label: "Cinematic", phrase: "Cinematic sweeping melody, strings and piano, building emotion" },
];

const NOTES = ["C", "C♯", "D", "E♭", "E", "F", "F♯", "G", "A♭", "A", "B♭", "B"];
// Values in the form the API takes for `keyscale`, e.g. "B♭ major".
export const KEY_NAMES = [
  ...NOTES.map((n) => ({ value: `${n} major`, label: `${n} Major` })),
  ...NOTES.map((n) => ({ value: `${n} minor`, label: `${n} Minor` })),
];
