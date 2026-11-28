// name: Hauslicht verteilen
// nodeId: 46c0d0f8.ce014
// flow: HOME
if (msg.topic !== 'house/lights' || typeof msg.payload !== 'boolean') return null;
const on = msg.payload;
// Each room uses the same command as its own dashboard controls.
return [
    {topic:'house/lights', payload:on},
    {topic:'light-controller/dashboard', payload:on ? {Command:'AllLightsOn'} : {Command:'AllLightsOff', KeepScenario:false, ramp:false}},
    {topic:'georgszimmer/set', payload:on ? {type:'on'} : {type:'off', ramp:false}},
    {topic:'sissi/light', payload:on}
];
