// T-1183 (REQ-PAY-010): the closed list of bases a sender may name for why the recipient qualifies, as the sender's claim on a send
// (ASSUMED list, pending T-1112 and the owner). It is the same list, in the same order, as the check constraint on
// `ops.transfer_send_wizard.qualification_basis` (ledger 0046; a test reads the migration text). Nothing that decides money reads it.
export const QUALIFICATION_BASES = ['military_service', 'yeshiva_or_seminary_study', 'university_study', 'religious_service', 'youth_program_or_camp', 'volunteering', 'other'] as const;

export type QualificationBasis = (typeof QUALIFICATION_BASES)[number];
