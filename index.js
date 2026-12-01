module.exports = {
    QA: require("./src/qa").QA,
    QAError: require("./src/qa").QAError,
    QAReporter: require("./src/reporter").QAReporter,
    QAAPI: require("./src/api").API,
    ExpectFramework: require("./src/expect").ExpectFramework,
    UserActionRecorder: require("./src/user-actions").UserActionRecorder,
    DebugModeController: require("./src/debug-mode").DebugModeController,
    DEBUG_DECISION: require("./src/debug-mode").DEBUG_DECISION,
    parseXlsx: require("./src/files/xlsx").parseXlsx,
    parseCsv: require("./src/files/csv").parseCsv,
};
