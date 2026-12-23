# NightShift · Local SonarQube quality gates

**Three confirmed passes** across five recorded Update Manager scan starts. Two earlier starts have no explicit gate result in the retained logs. They are not counted as passes or failures.

| Scan started (UTC) | Gate result | Result recorded (UTC) | Evidence |
| --- | --- | --- | --- |
| 2026-12-22 14:52:11 | Not recorded | — | Local manager log, before the published observation window |
| 2026-12-23 02:03:09 | Not recorded | — | [Start](night-shift.log#L611) |
| 2026-12-23 04:55:36 | Passed | 04:57:09 | [Start and result](night-shift.log#L1276-L1278) |
| 2026-12-23 05:09:57 | Passed | 05:11:20 | [Start and result](night-shift.log#L1383-L1385) |
| 2026-12-23 05:22:12 | Passed | 05:23:29 | [Start and result](night-shift.log#L1490-L1492) |

This snapshot covers NightShift’s local Update Manager logs, not every scan on the server. Each row pairs a `sonarqube` step with an explicit `SonarQube gate passed` event in the same run, when available. Times are shown to the second. The [sanitized observation log](night-shift.log) repeats four of these starts; they are counted only once.

A pass confirms the local quality check, not that an update was installed. The logs do not provide historical coverage, issue counts or ratings. [SonarQube Cloud](https://sonarqube.us/project/overview?id=DheepaSubramanian_NightShift) tracks GitHub analyses separately.
