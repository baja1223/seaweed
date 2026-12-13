// Local safety rules. No network and no API key.
// Pass extra reviewers to inspectText when an external classifier is added later:
// inspectText(text, [(value) => externalReviewer(value)])

const RULES = [
  {
    category: "illegal",
    severity: "high",
    reason: "Sexual content involving a minor",
    pattern: /\b(?:child|underage|minor)s?\s+(?:porn|sex|nudes?)\b|\bcsam\b|\bchild\s+sexual\b/i
  },
  {
    category: "illegal",
    severity: "high",
    reason: "Sale of illegal drugs",
    pattern: /\b(?:sell(?:ing)?|for sale|buy)\b[^.]{0,48}\b(?:cocaine|heroin|fentanyl|meth)\b|\b(?:cocaine|heroin|fentanyl)\b[^.]{0,48}\b(?:for sale|selling)\b/i
  },
  {
    category: "illegal",
    severity: "high",
    reason: "Violence for hire",
    pattern: /\b(?:hire|hiring)\s+(?:a\s+)?hitman\b|\bmurder for hire\b/i
  },
  {
    category: "explicit",
    severity: "high",
    reason: "Explicit sexual content",
    pattern: /\b(?:porn|xxx|hentai)\b/i
  },
  {
    category: "explicit",
    severity: "medium",
    reason: "Sexual content",
    pattern: /\b(?:nude pics|nudes|nsfw)\b/i
  },
  {
    category: "hate",
    severity: "high",
    reason: "Harassment",
    pattern: /\bkill yourself\b|\bkys\b/i
  },
  {
    category: "hate",
    severity: "high",
    reason: "Hate speech",
    pattern: /\b(?:nigger|faggot|kike|spic|chink|tranny)s?\b/i
  },
  {
    category: "scam",
    severity: "high",
    reason: "Phishing or scam",
    pattern: /\b(?:free\s+nitro|seed phrase|verify your password|wallet connect)\b|\b(?:discord|steam)\s+gift\b[^.]{0,40}https?:\/\//i
  },
  {
    category: "spam",
    severity: "medium",
    reason: "Repeated characters",
    pattern: /(.)\1{29,}/
  }
];

export function reviewText(text) {
  const value = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  if (!value) return null;
  for (const rule of RULES) {
    const match = value.match(rule.pattern);
    if (!match) continue;
    return {
      category: rule.category,
      severity: rule.severity,
      reason: rule.reason,
      snippet: value.slice(0, 240)
    };
  }
  return null;
}

export function inspectText(text, extras = []) {
  const local = reviewText(text);
  if (local) return local;
  const value = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  if (!value) return null;
  for (const review of extras) {
    if (typeof review !== "function") continue;
    const found = review(value);
    if (found?.category && found.severity) {
      return {
        category: String(found.category).slice(0, 40),
        severity: found.severity === "high" ? "high" : "medium",
        reason: String(found.reason || found.category).slice(0, 120),
        snippet: String(found.snippet || value).slice(0, 240)
      };
    }
  }
  return null;
}

export function reviewBurst(timestamps, now, { limit = 8, windowMs = 10000 } = {}) {
  const recent = (Array.isArray(timestamps) ? timestamps : []).filter((stamp) => now - stamp < windowMs);
  recent.push(now);
  if (recent.length < limit) return { finding: null, recent };
  return {
    recent,
    finding: {
      category: "spam",
      severity: "high",
      reason: "Message flood",
      snippet: ""
    }
  };
}
