// Redaction for feedback context: the probe's rules (~/.claude/skills/checkout-oncall/tools/probe.js) plus
// bearer tokens and common API-key shapes. Applied to everything written into data/feedback/<id>.md.

export function redact(input: unknown): string {
  return String(input ?? '')
    .replace(/(Deliver To|Delivery details)[\s\S]*?(Tap To Edit Address|Change|Add GST)/gi, '$1 <name+address> $2')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>')
    .replace(/(\+?91[\s-]?)?\b[6-9]\d{9}\b/g, '<phone>')
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '<jwt>')
    .replace(/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, '$1 <token>')
    .replace(/\b(sk|pk|rk|xox[abpr]|ghp|gho|github_pat|shpat|shpss|AKIA)[-_][\w-]{10,}/g, '<token>')
    .replace(/([?&](?:token|key|secret|password|access_token|api_key)=)[^&\s"']+/gi, '$1<redacted>')
    .replace(/\b[a-f0-9]{32,}\b/gi, '<token>')
    .replace(/("?(?:token|authorization|auth|password|secret|key|otp)"?\s*[:=]\s*)"[^"]*"/gi, '$1"<redacted>"')
    .replace(/("(?:address\d?|line\d|landmark|street|house|area|name|first_?name|last_?name|full_?name|firstname|lastname|phone|mobile|contact|email|alternate_?phone|gstin|gst_number)"\s*:\s*)"[^"]*"/gi, '$1"<pii>"');
}
