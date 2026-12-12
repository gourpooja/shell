// UDM consignee code (first 6 digits) -> Shell depot(s). A list means "either name":
// BYPL was renamed SMVB, so rows still saved as BYPL and rows saved as SMVB both match 023139.
// Several codes may point to one depot. Codes not listed here are asked once in UDM-BOT and remembered.
export const CONSIGNEE_DEPOT = {
  '023048': ['SBC'],            // SSE/C&W/SBC
  '023103': ['SGT'],            // SSE/C&W/SGT
  '023139': ['SMVB', 'BYPL'],   // SSE/C&W/BYPL
  '023218': ['YPR'],            // SSE/C&W/YPR
  '023425': ['BAND'],           // SSE/MEMU Shed/BAND
  '023498': ['BNC'],            // SSE/DEMU Shed/BNC
};
