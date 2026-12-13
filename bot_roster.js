export const AUDIENCE = [
  { username: "mira.chen", email: "mira.chen@viewers.pulseplay.local", displayName: "Mira Chen", bio: "Night-owl illustrator. Here for the quiet streams.", avatarHue: 262 },
  { username: "jordan.hale", email: "jordan.hale@viewers.pulseplay.local", displayName: "Jordan Hale", bio: "Cooks on Sundays and lurks on weeknights.", avatarHue: 28 },
  { username: "priya.nair", email: "priya.nair@viewers.pulseplay.local", displayName: "Priya Nair", bio: "Asks about the camera, then stays for the hang.", avatarHue: 168 },
  { username: "leo.marquez", email: "leo.marquez@viewers.pulseplay.local", displayName: "Leo Marquez", bio: "Music nerd. Notices the song under the talking.", avatarHue: 198 },
  { username: "samira.okonkwo", email: "samira.okonkwo@viewers.pulseplay.local", displayName: "Samira Okonkwo", bio: "Shows up late and stays until the end.", avatarHue: 332 },
  { username: "chris.adebayo", email: "chris.adebayo@viewers.pulseplay.local", displayName: "Chris Adebayo", bio: "Weekend football, weekday streams.", avatarHue: 142 },
  { username: "hana.sato", email: "hana.sato@viewers.pulseplay.local", displayName: "Hana Sato", bio: "Draws along when the stream is calm.", avatarHue: 48 },
  { username: "noah.berg", email: "noah.berg@viewers.pulseplay.local", displayName: "Noah Berg", bio: "Came from a friend's recommendation.", avatarHue: 210 },
  { username: "aisha.rahman", email: "aisha.rahman@viewers.pulseplay.local", displayName: "Aisha Rahman", bio: "Likes when people explain what they are doing.", avatarHue: 12 },
  { username: "elliot.park", email: "elliot.park@viewers.pulseplay.local", displayName: "Elliot Park", bio: "Usually watching from the couch.", avatarHue: 84 }
];

export const GREETINGS = [
  "hey, just got here",
  "oh nice, you're live",
  "hello from the couch",
  "hey, sound is good on my end",
  "dropping in. what are we making today?",
  "hi, I had this on in the background and stayed",
  "evening. glad I caught the start",
  "yo, the picture looks clear",
  "hello, first time on this one",
  "hey, I can see you fine"
];

export const LINES = [
  "that lighting is better than last time",
  "wait, do that part again",
  "ok that actually looks clean",
  "the audio is crisp tonight",
  "I like the slower pace",
  "haha I did not expect that",
  "this is a good hang",
  "the colors look right on my screen",
  "you make this look easy",
  "that cut was smooth",
  "I'm stealing that idea",
  "quiet in here but I'm still watching",
  "how long are you going tonight?",
  "what camera is that?",
  "is the song something you picked?",
  "are you taking breaks or going straight through?",
  "can you see chat from there?",
  "what are you working toward today?",
  "is this a one-off or a regular thing?",
  "any chance you show the setup later?",
  "ok I'm locked in",
  "this is the good part",
  "stay on this for a bit",
  "more of that please",
  "you found a good rhythm",
  "alright this rules",
  "the framing is nice",
  "I missed the beginning, what did I walk into?"
];

export function between(min, max, random = Math.random) {
  if (max <= min) return min;
  return Math.round(min + random() * (max - min));
}

export function joinDelays(count, min, max, random = Math.random) {
  if (count <= 0) return [];
  if (count === 1 || max <= min) return Array.from({ length: count }, () => min);
  const span = max - min;
  const delays = [];
  for (let index = 0; index < count; index += 1) {
    const base = min + (span * index) / (count - 1);
    const jitter = (random() - 0.5) * (span / count);
    delays.push(Math.round(Math.min(max, Math.max(min, base + jitter))));
  }
  delays.sort((left, right) => left - right);
  return delays;
}

export function pickLine(pool, recent, random = Math.random) {
  const blocked = new Set(recent);
  const open = pool.filter((line) => !blocked.has(line));
  const choices = open.length ? open : pool;
  const line = choices[Math.floor(random() * choices.length)];
  recent.push(line);
  while (recent.length > 12) recent.shift();
  return line;
}

export function shuffle(items, random = Math.random) {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [copy[index], copy[swap]] = [copy[swap], copy[index]];
  }
  return copy;
}
