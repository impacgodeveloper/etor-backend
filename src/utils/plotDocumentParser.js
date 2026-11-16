// Extracts plot fields from the text of a document (sale agreement, receipt,
// registration copy, survey sketch …) — the text comes from OCR (images) or
// the PDF's text layer. Pure function: no I/O, so it is easy to test.
//
// Every field is optional: only what is clearly found is returned, and the
// form lets the user correct or complete everything.

const NUM = String.raw`(\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|\d+(?:\.\d+)?)`; // 19,50,000 · 1950000 · 54.5
const SEP = String.raw`\s*[:\-–=.]?\s*`;                                   // "Plot No: " "Plot No. - "
const RS = String.raw`(?:rs\.?|inr|₹|rupees)?\s*`;

const toNumber = (s) => {
  if (s == null) return null;
  const n = Number(String(s).replace(/,/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
};
const clean = (s) => (s || "").replace(/[|_]+/g, " ").replace(/[ \t]+/g, " ").trim();
const first = (text, regexes) => {
  for (const re of regexes) {
    const m = text.match(re);
    if (m) return m;
  }
  return null;
};

const FACINGS = ["North-East", "North-West", "South-East", "South-West", "North", "South", "East", "West"];
const STATUSES = ["Available", "Sold", "Reserved", "Hold"];
const CROPS = ["Mango", "Sitaphal", "Coconut", "Banana"];

export function parsePlotDocument(rawText) {
  const text = clean(String(rawText || "").replace(/\r/g, ""));
  const flat = text.replace(/\n+/g, " ");
  const fields = {};

  // ── Plot number ──────────────────────────────────────────────────────────
  const plot = first(flat, [
    new RegExp(String.raw`plot\s*(?:no\.?|number|num|#)${SEP}([A-Z0-9][A-Z0-9\-\/]{0,15})`, "i"),
    new RegExp(String.raw`\bplot${SEP}([A-Z]{0,4}-?[A-Z]?-?\d{1,4}[A-Z]?)\b`, "i"),
  ]);
  if (plot) fields.plot_number = plot[1].replace(/[.,]$/, "").toUpperCase();

  // ── Survey number ("Survey No.: 115/2", "Sy. No. 204/A") ────────────────
  const survey = first(flat, [
    new RegExp(String.raw`(?:survey|sy\.?)\s*(?:no\.?|number|nos\.?)${SEP}([0-9][0-9A-Z\-\/]{0,15})`, "i"),
    new RegExp(String.raw`\bsurvey${SEP}([0-9][0-9A-Z\-\/]{0,15})`, "i"),
  ]);
  if (survey) fields.survey_number = survey[1].replace(/[.,]$/, "").toUpperCase();

  // ── Layout / block names (matched to real layouts by the app) ────────────
  const layout = flat.match(new RegExp(String.raw`(?:layout|venture|project)\s*(?:name)?${SEP}([A-Za-z][A-Za-z0-9 &'.-]{2,40}?)(?=\s*(?:,|\n|$|village|survey|sy\.|plot|block|facing|area|\d))`, "i"));
  if (layout) fields.layout_name = layout[1].trim();
  const block = flat.match(/\bblock\s*[:\-]?\s*([A-Z0-9]{1,3})\b/i);
  if (block) fields.block_name = `Block ${block[1].toUpperCase()}`;

  // ── Dimensions: "54 x 50 ft", "Length: 54 ft  Width: 50 ft" ─────────────
  const dims = flat.match(new RegExp(String.raw`${NUM}\s*(?:ft|feet|'|ft\.)?\s*[x×X*]\s*${NUM}\s*(?:ft|feet|'|sq)?`, "i"));
  const len = flat.match(new RegExp(String.raw`length${SEP}${NUM}`, "i"));
  const wid = flat.match(new RegExp(String.raw`(?:width|breadth)${SEP}${NUM}`, "i"));
  if (len) fields.length = toNumber(len[1]);
  if (wid) fields.width = toNumber(wid[1]);
  if (dims && !fields.length && !fields.width) {
    const a = toNumber(dims[1]), b = toNumber(dims[2]);
    if (a && b && a < 2000 && b < 2000) { fields.length = a; fields.width = b; }
  }

  // ── Area ("Area: 2700 sq ft (300 sq yd)", "300 sq. yards") ───────────────
  // Skip values that belong to "Extended/extra area" — that's a separate field.
  const notExtended = (m) => m && !/(extend|extra|additional|bonus)\w*\s*area\s*[:\-]?\s*$/i.test(flat.slice(Math.max(0, m.index - 30), m.index + m[0].indexOf(m[1])));
  const allMatches = (re) => [...flat.matchAll(new RegExp(re.source, "gi"))];
  const sqft = allMatches(new RegExp(String.raw`${NUM}\s*(?:sq\.?\s*ft|sft|square\s*feet)`)).find(notExtended);
  const sqyd = allMatches(new RegExp(String.raw`${NUM}\s*(?:sq\.?\s*(?:yd|yards?)|square\s*yards?|gajam|gajalu)`)).find(notExtended);
  if (sqft) fields.area_sqft = toNumber(sqft[1]);
  if (sqyd) fields.area_sq_yards = toNumber(sqyd[1]);
  if (fields.length && fields.width) fields.area_sqft = +(fields.length * fields.width).toFixed(2);
  if (!fields.area_sqft && fields.area_sq_yards) fields.area_sqft = Math.round(fields.area_sq_yards * 9);
  // One side + area → the other side.
  if (fields.area_sqft && fields.length && !fields.width) fields.width = +(fields.area_sqft / fields.length).toFixed(2);
  if (fields.area_sqft && fields.width && !fields.length) fields.length = +(fields.area_sqft / fields.width).toFixed(2);

  const ext = flat.match(new RegExp(String.raw`(?:area\s*extended|extended\s*area|extra\s*area|additional\s*area)${SEP}${NUM}`, "i"));
  if (ext) fields.area_extended = toNumber(ext[1]);

  // ── Price ────────────────────────────────────────────────────────────────
  const rate = first(flat, [
    new RegExp(String.raw`(?:price|rate|cost)\s*(?:per|\/)\s*(?:sq\.?\s*(?:yd|yard)s?|square\s*yards?|gajam)${SEP}${RS}${NUM}`, "i"),
    new RegExp(String.raw`${RS}${NUM}\s*(?:\/-)?\s*(?:per|\/)\s*(?:sq\.?\s*(?:yd|yard)s?|square\s*yards?|gajam)`, "i"),
  ]);
  if (rate) fields.price_per_sq_yard = toNumber(rate[1]);
  const total = flat.match(new RegExp(String.raw`(?:total\s*(?:price|amount|cost|value|consideration)|sale\s*(?:price|consideration))${SEP}${RS}${NUM}`, "i"));
  if (total) fields.total_price = toNumber(total[1]);
  if (!fields.price_per_sq_yard && fields.total_price) {
    const sqYards = (fields.length && fields.width ? fields.length * fields.width : fields.area_sqft) / 9;
    if (sqYards > 0) { fields.price_per_sq_yard = Math.round(fields.total_price / sqYards); fields.price_derived = true; }
  }

  // ── Facing ───────────────────────────────────────────────────────────────
  const facingRe = String.raw`(north[\s-]?east|north[\s-]?west|south[\s-]?east|south[\s-]?west|north|south|east|west)`;
  const facing = first(flat, [new RegExp(String.raw`facing${SEP}${facingRe}`, "i"), new RegExp(String.raw`${facingRe}\s*facing`, "i")]);
  if (facing) {
    const f = facing[1].toLowerCase().replace(/\s+/, "-");
    fields.facing = FACINGS.find((x) => x.toLowerCase() === f) || null;
    if (!fields.facing) delete fields.facing;
  }

  // ── Status / payment / registration ──────────────────────────────────────
  const status = flat.match(new RegExp(String.raw`status${SEP}(${STATUSES.join("|")})`, "i"));
  if (status) fields.status = STATUSES.find((s) => s.toLowerCase() === status[1].toLowerCase());
  else if (/\b(agreement|sale\s*deed|registration|receipt|allot(?:ment|ted)|purchaser|buyer)\b/i.test(flat)) fields.status = "Sold";

  const paid = first(flat, [
    new RegExp(String.raw`(?:amount\s*)?paid(?:\s*amount|\s*to\s*date)?${SEP}${RS}${NUM}`, "i"),
    new RegExp(String.raw`received${SEP}${RS}${NUM}`, "i"),
  ]);
  if (paid) fields.paid_amount = toNumber(paid[1]);

  if (/registration\s*(?:status)?\s*[:\-]?\s*(?:completed|done|registered)/i.test(flat) || /\bregistered\b/i.test(flat)) fields.registration_status = "Completed";
  else if (/registration\s*(?:status)?\s*[:\-]?\s*(?:not\s*completed|pending|not\s*started)/i.test(flat)) fields.registration_status = "Not Completed";

  // ── Crops ("Mango: 12 plants", "120 Banana trees") ───────────────────────
  const crops = {};
  for (const crop of CROPS) {
    const m = first(flat, [
      new RegExp(String.raw`${crop}\w*${SEP}(?:trees|plants)?${SEP}(\d{1,4})\b`, "i"),
      new RegExp(String.raw`\b(\d{1,4})\s*(?:nos\.?\s*)?${crop}`, "i"),
    ]);
    if (m) crops[crop] = Number(m[1]);
  }
  if (Object.keys(crops).length) fields.crops = crops;

  // ── Referral code ────────────────────────────────────────────────────────
  const refer = flat.match(/refer(?:ral|ence)?\s*code\s*[:\-]?\s*([A-Z0-9][A-Z0-9\-]{2,20})/i);
  if (refer) fields.refer_code = refer[1].toUpperCase();

  return fields;
}
