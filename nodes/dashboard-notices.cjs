'use strict';

// Use the same transient socket transport as the installed Dashboard 1 toast node.
// A reconnect must never replay an old chime or a previous programme end.
function publisher(RED, warn) {
    let dashboard;
    return event => {
        try {
            dashboard ??= require(require.resolve('node-red-dashboard/ui.js', {paths:[RED.settings.userDir]}))(RED);
            dashboard.emitSocket('georgshome-notice', event);
        } catch (error) {
            warn('Dashboard-Meldung konnte nicht zugestellt werden: '+error.message);
        }
    };
}
module.exports = {publisher};
