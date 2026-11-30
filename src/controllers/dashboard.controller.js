// import { supabase } from "../config/supabase.js";

// // GET /api/dashboard/stats
// export const getDashboardStats = async (req, res, next) => {
//   try {
//     const [layouts, blocks, plots, partners, payments] = await Promise.all([
//       supabase.from("layouts").select("id", { count: "exact", head: true }),
//       supabase.from("blocks").select("id", { count: "exact", head: true }),
//       supabase.from("plots").select("status, total_price, paid_amount"),
//       supabase.from("partners").select("id", { count: "exact", head: true }),
//       supabase.from("payments").select("amount"),
//     ]);

//     const plotsData = plots.data || [];
//     const totalPlotValue = plotsData.reduce((sum, p) => sum + Number(p.total_price || 0), 0);
//     const totalCollected = plotsData.reduce((sum, p) => sum + Number(p.paid_amount || 0), 0);
//     const availablePlots = plotsData.filter((p) => p.status === "Available").length;
//     const soldPlots = plotsData.filter((p) => p.status === "Sold").length;
//     const totalRevenue = (payments.data || []).reduce((sum, p) => sum + Number(p.amount || 0), 0);

//     res.status(200).json({
//       success: true,
//       data: {
//         total_layouts: layouts.count || 0,
//         total_blocks: blocks.count || 0,
//         total_plots: plotsData.length,
//         available_plots: availablePlots,
//         sold_plots: soldPlots,
//         total_partners: partners.count || 0,
//         total_plot_value: totalPlotValue,
//         total_collected: totalCollected,
//         outstanding_balance: totalPlotValue - totalCollected,
//         total_payment_revenue: totalRevenue,
//       },
//     });
//   } catch (err) {
//     next(err);
//   }
// };
import { pool } from "../config/supabase.js";

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

// GET /api/dashboard/stats
export const getDashboardStats = async (req, res, next) => {
  try {
    const schema = String(req.tenantSchema || "");
    if (!SCHEMA_RE.test(schema)) throw new Error("Invalid tenant context");

    // Totals are computed by PostgreSQL (SUM/COUNT) instead of downloading every plot and payment row.
    const agg = await pool.query(
      `SELECT
         (SELECT count(*) FROM "${schema}".layouts)::int AS total_layouts,
         (SELECT count(*) FROM "${schema}".blocks)::int AS total_blocks,
         (SELECT count(*) FROM "${schema}".partners)::int AS total_partners,
         (SELECT count(*) FROM "${schema}".plots)::bigint AS total_plots,
         (SELECT count(*) FROM "${schema}".plots WHERE status = 'Available')::bigint AS available_plots,
         (SELECT count(*) FROM "${schema}".plots WHERE status = 'Sold')::bigint AS sold_plots,
         (SELECT COALESCE(SUM(total_price), 0) FROM "${schema}".plots)::float8 AS total_plot_value,
         (SELECT COALESCE(SUM(paid_amount), 0) FROM "${schema}".plots)::float8 AS total_collected,
         (SELECT COALESCE(SUM(amount), 0) FROM "${schema}".payments)::float8 AS total_revenue`
    );

    const a = agg.rows[0];
    const plotsData = { length: Number(a.total_plots) };
    const totalPlotValue = Number(a.total_plot_value);
    const totalCollected = Number(a.total_collected);
    const availablePlots = Number(a.available_plots);
    const soldPlots = Number(a.sold_plots);
    const totalRevenue = Number(a.total_revenue);

    res.status(200).json({
      success: true,
      data: {
        total_layouts: a.total_layouts,
        total_blocks: a.total_blocks,
        total_plots: plotsData.length,
        available_plots: availablePlots,
        sold_plots: soldPlots,
        total_partners: a.total_partners,
        total_plot_value: totalPlotValue,
        total_collected: totalCollected,
        outstanding_balance: totalPlotValue - totalCollected,
        total_payment_revenue: totalRevenue,
      },
    });
  } catch (err) {
    next(err);
  }
};