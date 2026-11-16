import jwt from "jsonwebtoken";

// Guards /uploads/<tenant>/<subdir>/<file>.
//
// Files are only served to a signed-in staff member or partner of the SAME
// tenant that owns the folder. Browsers can't attach an Authorization header
// to <img> tags or to a file opened in a new tab, so the token may also come
// as ?token=<JWT> (the apps append it; the realtime socket does the same).
export const requireUploadAccess = (req, res, next) => {
  const header = req.headers.authorization;
  const token = header?.startsWith("Bearer ") ? header.slice(7) : req.query.token;
  if (!token || typeof token !== "string") {
    return res.status(401).json({ success: false, message: "Sign in to view this file" });
  }

  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    return res.status(401).json({ success: false, message: "Invalid or expired token" });
  }

  // req.path is relative to the /uploads mount: "/<tenant>/<subdir>/<file>".
  // Decode BEFORE checking, and refuse any "." / ".." segment (incl. %2e%2e
  // and backslash forms): otherwise "/impac/../rajababu/x.pdf" passes the
  // tenant check as "impac" and the static server then resolves it into
  // another tenant's folder.
  let segments;
  try {
    segments = decodeURIComponent(req.path).split(/[\\/]+/).filter(Boolean);
  } catch {
    return res.status(400).json({ success: false, message: "Bad file path" });
  }
  if (segments.some((s) => s === "." || s === ".." || s.includes("\0"))) {
    return res.status(400).json({ success: false, message: "Bad file path" });
  }
  const firstSegment = segments[0] || "";

  if (!decoded.tenant_schema || firstSegment !== decoded.tenant_schema) {
    // 404 rather than 403 so other tenants' file names can't be probed.
    return res.status(404).json({ success: false, message: "File not found" });
  }

  // Files are private to the signed-in user — don't let shared caches keep them.
  res.set("Cache-Control", "private, max-age=300");
  next();
};

// morgan logs the full URL; never write the ?token=<JWT> into the logs.
export const redactTokenInUrl = (url = "") => url.replace(/([?&]token=)[^&]*/gi, "$1[redacted]");
