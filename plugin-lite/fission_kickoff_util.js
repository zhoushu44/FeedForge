(function(){"use strict";function o(n){const i=String(n||"").split(`
`).map(e=>e.trim()).filter(Boolean);return{lines:i.slice(0,20),overflow:i.length>20}}function t(n,i){return String(n||"").replace(/\/$/,"")+"/#__fission_kickoff__="+encodeURIComponent((i||[]).join(`
`))}globalThis.FissionKickoffUtil={parseKickoffLines:o,buildKickoffUrl:t,MAX_LINES:20}})();
