/**
 * Houston's automated-email editor (D-057) is paused (D-069, 2026-12-21).
 *
 * It was built for Salesforce flows calling Houston with a template id, but
 * no template was ever published, and the plan for automated emails is being
 * rethought as part of the move off Salesforce (PRD #806, on hold).
 * Endurance's lifecycle emails are unaffected: Houston sends them through
 * the external send API, and staff edit them in Endurance's own admin.
 *
 * While paused, the project page hides the "Automated emails" tab, the
 * editor routes redirect to the project, the activation wizard creates no
 * template shells, and every editing action refuses. Nothing is deleted.
 * Set AUTOMATED_EMAIL_EDITOR_ENABLED=true to show it again.
 */
export function isAutomatedEmailEditorEnabled(): boolean {
  return process.env.AUTOMATED_EMAIL_EDITOR_ENABLED === "true";
}

export const AUTOMATED_EMAIL_EDITOR_PAUSED_MESSAGE =
  "Automated emails are paused in Houston while the plan for them is reworked. Endurance's emails are still edited in Endurance.";
