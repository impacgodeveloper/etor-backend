// Early, module-independent validation of the standard list parameters, mounted once for all /api routes:
//
//   limit, cursor, search, sort_by, sort_order, status, start_date, end_date
//
// It rejects malformed requests with a 400 before any controller or database work: a cursor that is too
// long, a sort_order other than asc/desc, an unparseable date, or a start_date after the end_date.
// It does NOT decide which filters or sort columns a module supports (each endpoint whitelists its own
// in its list spec), does NOT touch authentication or tenant selection, and never reads the database.
// A request without any paging/sort/date parameter passes straight through untouched.
import { validateStandardParams, ListQueryError } from "../utils/pagination.js";

const STANDARD_KEYS = ["limit", "cursor", "page", "sort_by", "sortBy", "sort_order", "sortOrder", "sort", "start_date", "end_date", "dateFrom", "dateTo"];

export const paginationValidator = (req, res, next) => {
  if (req.method !== "GET") return next();
  if (!STANDARD_KEYS.some((k) => req.query[k] !== undefined)) return next();
  try {
    validateStandardParams(req.query);
    return next();
  } catch (err) {
    if (err instanceof ListQueryError) {
      return res.status(400).json({ success: false, message: err.message, code: err.code });
    }
    return next(err);
  }
};
