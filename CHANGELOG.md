# Changelog

## [1.21.0](https://github.com/rafalpodles/board-planner/compare/v1.20.0...v1.21.0) (2027-01-02)


### Features

* a board connected to Jira syncs by itself, and says what is out of step (BP-686) ([#901](https://github.com/rafalpodles/board-planner/issues/901)) ([a45d8e5](https://github.com/rafalpodles/board-planner/commit/a45d8e56b0706d4e5e67feae54ede65960edaca0))
* a done column lets a task in only when its rules are met (BP-1253) ([#922](https://github.com/rafalpodles/board-planner/issues/922)) ([e1ed151](https://github.com/rafalpodles/board-planner/commit/e1ed1519b06931ab82b55c648a45bf30a16dcb5a))
* a library of skills on the Agents page, beside gates and steps (BP-1262) ([#910](https://github.com/rafalpodles/board-planner/issues/910)) ([d3f4448](https://github.com/rafalpodles/board-planner/commit/d3f444806688749e5fd89bf221ad1f4121a7cb96))
* a live board, what waits for you, questions over MCP, larger skills, CI by its newest run, shorter texts (BP-1248, BP-1284, BP-1258, BP-1334, BP-1270, BP-1323, BP-1324, BP-1321, BP-1337, BP-1338, BP-1318, BP-1319, BP-1313, BP-1322, BP-1306) ([#939](https://github.com/rafalpodles/board-planner/issues/939)) ([501608e](https://github.com/rafalpodles/board-planner/commit/501608ea6cbe8bb8620b749eb49d9f229375008e))
* a Now view of the board: being worked on, waiting for a person, gone quiet (BP-1247) ([#923](https://github.com/rafalpodles/board-planner/issues/923)) ([d6820db](https://github.com/rafalpodles/board-planner/commit/d6820db09e914395d99d95ecee4f435a4bb928be))
* a person approves a change on the board, and a done column's rules are set in Settings (BP-1290, BP-1254) ([#931](https://github.com/rafalpodles/board-planner/issues/931)) ([1e24ecc](https://github.com/rafalpodles/board-planner/commit/1e24eccf1f63cbd5ea88627fe1592773d1e21c25))
* a person can stop a run, and the worker's small fixes (BP-1278, BP-1307, BP-1325, BP-1326) ([#933](https://github.com/rafalpodles/board-planner/issues/933)) ([a9ac6bf](https://github.com/rafalpodles/board-planner/commit/a9ac6bf909eae8b92445ead504e46262af60dab7))
* a person's answer in the comments reaches the agent's next run (BP-1266) ([#907](https://github.com/rafalpodles/board-planner/issues/907)) ([dbb89e4](https://github.com/rafalpodles/board-planner/commit/dbb89e4fd25516e59552808e3d6434c099538480))
* a refused move says what is missing, and a person can pass it with a reason (BP-1255) ([#927](https://github.com/rafalpodles/board-planner/issues/927)) ([b0407ae](https://github.com/rafalpodles/board-planner/commit/b0407ae85f7e9bed421ff560cdd9a0f8ac5367f8))
* a run repairs what its checks refuse, shows a plan first, goes on after an answer, and follows the board's rules and skills (BP-1273, BP-1294, BP-1276, BP-1314, BP-1268, BP-1329, BP-1342, BP-1271, BP-1261, BP-1263, BP-1277, BP-1345) ([#946](https://github.com/rafalpodles/board-planner/issues/946)) ([5c30aa6](https://github.com/rafalpodles/board-planner/commit/5c30aa6cb3372487503d11fddd976756774eafe0))
* a task says whether the commit to be merged is proven, and who reported what about it (BP-1291) ([#925](https://github.com/rafalpodles/board-planner/issues/925)) ([d14ad14](https://github.com/rafalpodles/board-planner/commit/d14ad14e695c60c8a258399573f8b70349f1bb2e))
* add skills from a GitHub repository, and see and accept their updates (BP-1298, BP-1264) ([#928](https://github.com/rafalpodles/board-planner/issues/928)) ([9775f02](https://github.com/rafalpodles/board-planner/commit/9775f021916aff79bdbb35596d3e3cc3427235a3))
* agents take a task before they start, and the board shows who holds it (BP-1246, BP-1281, BP-1282) ([#913](https://github.com/rafalpodles/board-planner/issues/913)) ([e56531f](https://github.com/rafalpodles/board-planner/commit/e56531fc3dff3fe253b8fd2c5c62af3bafe20742))
* an agent asks a question on the task and goes on with the answer (BP-1267, BP-1285) ([#924](https://github.com/rafalpodles/board-planner/issues/924)) ([217d143](https://github.com/rafalpodles/board-planner/commit/217d1438b9c3104574581af024f42d928ce936ae))
* bring the issues of a Jira project to a board, and keep them up to date (BP-686) ([#899](https://github.com/rafalpodles/board-planner/issues/899)) ([22579ed](https://github.com/rafalpodles/board-planner/commit/22579ed998a9d113301be0f9f8d8712ae60932a8))
* changes made on a board go to its Jira project, and new tasks become issues there (BP-686) ([#900](https://github.com/rafalpodles/board-planner/issues/900)) ([20ff9a2](https://github.com/rafalpodles/board-planner/commit/20ff9a21f8b97c0918c4c767659be4c490563dae))
* CI on a merged pull request stays known, and one can be read again on demand (BP-1289) ([#905](https://github.com/rafalpodles/board-planner/issues/905)) ([3fc79e5](https://github.com/rafalpodles/board-planner/commit/3fc79e524cfef97c6a7eeeee7da90da6391d1ee0))
* Coda is called Superhuman Docs, and new boards use its current API host (BP-852) ([#895](https://github.com/rafalpodles/board-planner/issues/895)) ([6233def](https://github.com/rafalpodles/board-planner/commit/6233defd87c38f24acdcbdb4156a6d2efa0c53ca))
* delivered work goes back to its agent with remarks, picked comments or failed CI, and a task shows what its run is doing (BP-1269, BP-1286, BP-1274, BP-1288, BP-1335, BP-1317, BP-1341) ([#947](https://github.com/rafalpodles/board-planner/issues/947)) ([8fbd329](https://github.com/rafalpodles/board-planner/commit/8fbd3295bb365cc7b45a1ba64c685532179d4555))
* GitHub tells a board about pull requests and CI through a webhook (BP-1256) ([#915](https://github.com/rafalpodles/board-planner/issues/915)) ([4857076](https://github.com/rafalpodles/board-planner/commit/48570761b107a588010412d62c186d956f7585ff))
* how each agent is doing, by what it delivered, what refused it and what it cost (BP-1279) ([#909](https://github.com/rafalpodles/board-planner/issues/909)) ([380ebee](https://github.com/rafalpodles/board-planner/commit/380ebee0c44a39aa2e4ce04842da50b6b3156b40))
* MONGODB_DB names the app's database, as it does for every script (BP-1188) ([#894](https://github.com/rafalpodles/board-planner/issues/894)) ([0507f70](https://github.com/rafalpodles/board-planner/commit/0507f702d1a0b474f36bd6e9a6038dbd86d400f2))
* skills for an agent, a correction becomes a board's rule, Approve names the pull request, CI read again after the merge (BP-1343, BP-1263, BP-1277, BP-1339, BP-1340) ([#944](https://github.com/rafalpodles/board-planner/issues/944)) ([8d54b54](https://github.com/rafalpodles/board-planner/commit/8d54b542f4ab5c440275bfe4dde5f836f293f1a4))
* the coding step is told the epic, the linked tasks and the fields (BP-1275) ([#917](https://github.com/rafalpodles/board-planner/issues/917)) ([7222e59](https://github.com/rafalpodles/board-planner/commit/7222e59676b32ae5ef3e1c56f51b7be539165d81))
* the server can tell one agent session from another over MCP (BP-1280) ([#904](https://github.com/rafalpodles/board-planner/issues/904)) ([2e4e06f](https://github.com/rafalpodles/board-planner/commit/2e4e06fc0a79701ec27d5eb0d8a2b4b41a55ceb8))
* the worker tells the board which checks passed, and on which commit (BP-1257) ([#921](https://github.com/rafalpodles/board-planner/issues/921)) ([19bf0d3](https://github.com/rafalpodles/board-planner/commit/19bf0d37bf6639f116809e2f7b923c3ef44d3c7f))


### Bug Fixes

* a Claude usage limit holds Claude Code on that machine instead of repeating the task (BP-1244) ([#898](https://github.com/rafalpodles/board-planner/issues/898)) ([ac96700](https://github.com/rafalpodles/board-planner/commit/ac967006ba25fd6ae0299fe847b8fcf5812cae65))
* a Codex usage limit gives the task back, and the worker renews Codex's login (BP-1095) ([#893](https://github.com/rafalpodles/board-planner/issues/893)) ([e8cc86c](https://github.com/rafalpodles/board-planner/commit/e8cc86cd567b0c5c3031dcaa25357f72dab26d10))
* a rerun leaves commits somebody else pushed to its pull request (BP-1292) ([#908](https://github.com/rafalpodles/board-planner/issues/908)) ([20fce70](https://github.com/rafalpodles/board-planner/commit/20fce703555e2e62689182cbc7bfc210d1dac470))
* a review on Codex sees none of the repository's skills (BP-1297) ([#903](https://github.com/rafalpodles/board-planner/issues/903)) ([2f0b165](https://github.com/rafalpodles/board-planner/commit/2f0b16597ff3a735965a5cb5e79b062a709fd49a))
* a run is judged only by its own work, gets the task's pictures and answers, and never drops a commit nobody pushed (BP-1295, BP-1303, BP-1287, BP-1293, BP-1300, BP-1315) ([#929](https://github.com/rafalpodles/board-planner/issues/929)) ([e59085e](https://github.com/rafalpodles/board-planner/commit/e59085e828efe31d14b079779224a84ccb10c385))
* a symlink is judged by the folder it stands for and by where it leads (BP-1302, BP-1304) ([#914](https://github.com/rafalpodles/board-planner/issues/914)) ([472566c](https://github.com/rafalpodles/board-planner/commit/472566c4859cd46a2f1a40bfb03ed2a1c46ea4fb))
* an edit behind a protected link is judged as an edit in the protected folder (BP-1305) ([#918](https://github.com/rafalpodles/board-planner/issues/918)) ([ba2b9e3](https://github.com/rafalpodles/board-planner/commit/ba2b9e3e4d10bcb5e36f5ec63a6441adb74f0cf9))
* an MCP request whose body is not JSON, or is too big, is answered at once (BP-1299) ([#912](https://github.com/rafalpodles/board-planner/issues/912)) ([0eefe0d](https://github.com/rafalpodles/board-planner/commit/0eefe0d1a91ca758b386d36b5e4748e5bad0d314))
* CI is judged by the checks the base branch requires, where it requires any (BP-1311) ([#920](https://github.com/rafalpodles/board-planner/issues/920)) ([648eb0e](https://github.com/rafalpodles/board-planner/commit/648eb0e60ed61753183fa355f5817c5c0613d219))
* mcp and other names that read as the platform's own are refused at sign-up (BP-1283) ([#902](https://github.com/rafalpodles/board-planner/issues/902)) ([a17996e](https://github.com/rafalpodles/board-planner/commit/a17996e8e7f48e0a355c3f0ea23b8f498bf8ccea))
* the production build type-checks what it ships, not the tests, and needs half the memory (BP-1328) ([#926](https://github.com/rafalpodles/board-planner/issues/926)) ([9ea6a1e](https://github.com/rafalpodles/board-planner/commit/9ea6a1e755eccfd83d7c5f951d45b63967e91bca))
* the setup checklist turns green only when the machine can run this board's checks (BP-1249) ([#906](https://github.com/rafalpodles/board-planner/issues/906)) ([aadb318](https://github.com/rafalpodles/board-planner/commit/aadb3182f1728dc4947812837fbd5b6ad4d087c0))
* three causes of test runs that went red for nothing, one of them a fault in the worker (BP-1327, BP-1320, BP-1336) ([#935](https://github.com/rafalpodles/board-planner/issues/935)) ([9c64354](https://github.com/rafalpodles/board-planner/commit/9c643541f5503817e677a2c18e3b70b8ff8d0385))
* **worker:** a coding CLI is tried inside the sandbox before work is claimed, and a linked ~/.claude is read there (BP-1309, BP-1310) ([#919](https://github.com/rafalpodles/board-planner/issues/919)) ([518ed3d](https://github.com/rafalpodles/board-planner/commit/518ed3d1dcb0d102e24c557075690724beaf9e9b))
* **worker:** a stopped command takes its child processes with it without the sandbox, and a Codex that missed one check is asked again (BP-1312, BP-1316) ([#941](https://github.com/rafalpodles/board-planner/issues/941)) ([74880c4](https://github.com/rafalpodles/board-planner/commit/74880c474455c14796f16c0c7e64ff86153fe5e3))
* **worker:** start a program behind any chain of links in a shut home (BP-1308) ([#916](https://github.com/rafalpodles/board-planner/issues/916)) ([ade76d7](https://github.com/rafalpodles/board-planner/commit/ade76d78a7c6d6e24d91ef6ed6cd63e46b73fed3))

## [1.20.0](https://github.com/rafalpodles/board-planner/compare/v1.19.0...v1.20.0) (2027-01-01)


### Features

* a page already visited opens again without waiting for the server (BP-1238) ([#879](https://github.com/rafalpodles/board-planner/issues/879)) ([3b375c9](https://github.com/rafalpodles/board-planner/commit/3b375c967dd1f19fedbd93ca8293da5d82b8a3f1))


### Bug Fixes

* a custom field changed on an open task leaves the others as somebody else has made them (BP-1240) ([#884](https://github.com/rafalpodles/board-planner/issues/884)) ([fa7af0f](https://github.com/rafalpodles/board-planner/commit/fa7af0fc301fa8427e455ea255305a2f30f72abe))
* a pick in a multi-select field of the list keeps the options changed elsewhere (BP-1236) ([#882](https://github.com/rafalpodles/board-planner/issues/882)) ([1e3a66c](https://github.com/rafalpodles/board-planner/commit/1e3a66c66f034dfb0dc02566a55840f82079d119))
* a run on Claude Code applies no settings file, and still gets the checkout's CLAUDE.md (BP-1241) ([#889](https://github.com/rafalpodles/board-planner/issues/889)) ([df35712](https://github.com/rafalpodles/board-planner/commit/df35712f351494be49c1578cf86236d668278fbd))
* Escape, agent setup, handover, audit and small UI defects (BP-1227, BP-1216, BP-1228, BP-1232, BP-1191, BP-1192) ([#888](https://github.com/rafalpodles/board-planner/issues/888)) ([d5560a0](https://github.com/rafalpodles/board-planner/commit/d5560a0443ccca316dc66991f40d8bf6e7248606))
* tests no longer depend on the year, and ws is out of four high advisories (BP-1243) ([#892](https://github.com/rafalpodles/board-planner/issues/892)) ([6fc48a3](https://github.com/rafalpodles/board-planner/commit/6fc48a35a9e3d798531df2bc46b8fabdb3721b8d))
* the PM agent answers another board's task key as not found, and its read tools run in an e2e turn (BP-1087) ([#885](https://github.com/rafalpodles/board-planner/issues/885)) ([88a6839](https://github.com/rafalpodles/board-planner/commit/88a68398f77dfb9a9635fc17e67b63c0ae918c5a))
* the worker renews claude's login before each run (BP-1239) ([#887](https://github.com/rafalpodles/board-planner/issues/887)) ([6340933](https://github.com/rafalpodles/board-planner/commit/63409331f525632f81f2a23615d0ec11e2d406d4))

## [1.19.0](https://github.com/rafalpodles/board-planner/compare/v1.18.0...v1.19.0) (2026-12-25)


### Features

* a board gone back to is drawn at once, and its list takes the server a quarter of the work (BP-1234, BP-1235) ([#878](https://github.com/rafalpodles/board-planner/issues/878)) ([10c3a84](https://github.com/rafalpodles/board-planner/commit/10c3a84b2448a20fbb5c1a12edd012d53ebc5b38))
* account and admin settings share the project settings shell, cards and save bar (BP-1212) ([#862](https://github.com/rafalpodles/board-planner/issues/862)) ([47623ca](https://github.com/rafalpodles/board-planner/commit/47623ca65f77e8e57f2894dfde07e5f157228cb1))
* colour only from tokens and the project's own swatches (BP-1205) ([#860](https://github.com/rafalpodles/board-planner/issues/860)) ([a2ce203](https://github.com/rafalpodles/board-planner/commit/a2ce20349d3986bccb36b48f1aff16e370def23f))
* design-system tokens in the theme, and a ratchet on sizes and colours outside them (BP-1197) ([#851](https://github.com/rafalpodles/board-planner/issues/851)) ([f87a53f](https://github.com/rafalpodles/board-planner/commit/f87a53f87f5e4722da4bbb539daa5785cc11bdbc))
* every arbitrary text size onto the named text styles (BP-1198) ([#852](https://github.com/rafalpodles/board-planner/issues/852)) ([85bb101](https://github.com/rafalpodles/board-planner/commit/85bb101d113983fdba0089fad8266874c02bd015))
* headings onto the title styles and figures onto text-metric (BP-1200) ([#853](https://github.com/rafalpodles/board-planner/issues/853)) ([0df3192](https://github.com/rafalpodles/board-planner/commit/0df3192f5fa7df7baf2e3f8bd12836ea2a9899c3))
* IconButton, link-style buttons and a ratchet on raw controls (BP-1222) ([#870](https://github.com/rafalpodles/board-planner/issues/870)) ([78f1017](https://github.com/rafalpodles/board-planner/commit/78f1017490de81b17ac863a2f96e0a70d0975385))
* icons come from lucide-react instead of hand-drawn inline SVGs (BP-1217) ([#866](https://github.com/rafalpodles/board-planner/issues/866)) ([8a0f363](https://github.com/rafalpodles/board-planner/commit/8a0f363097b850d0de1d26a595f8f51f7be1bcbe))
* one AuthCard for every sign-in, invite, reset, enrol, confirm and OAuth consent page (BP-1203) ([#857](https://github.com/rafalpodles/board-planner/issues/857)) ([a9bc372](https://github.com/rafalpodles/board-planner/commit/a9bc372b53e86418ed77b492e73f4c02d6e9e179))
* one Loading indicator a screen reader names, a visible Board/List segment, one focus outline and one scrim (BP-1201) ([#854](https://github.com/rafalpodles/board-planner/issues/854)) ([5597120](https://github.com/rafalpodles/board-planner/commit/5597120fa52a5b1008a7fdd4adc7e60fafbcecd9))
* PageHeader spans the main column, content takes one width, and Search and Notifications share one ListRow (BP-1213) ([#863](https://github.com/rafalpodles/board-planner/issues/863)) ([fbbfe3b](https://github.com/rafalpodles/board-planner/commit/fbbfe3b14ff44083fa4100394645737af0e1d8b4))
* Pill, Tag and SourceTag replace seven hand-made label implementations (BP-1204) ([#856](https://github.com/rafalpodles/board-planner/issues/856)) ([fcb67fe](https://github.com/rafalpodles/board-planner/commit/fcb67fe45be975b6bda2ba887d51589fd492bbf6))
* Tabs and SegmentedControl, and the board toolbar in one row on a phone (BP-1211) ([#861](https://github.com/rafalpodles/board-planner/issues/861)) ([6250917](https://github.com/rafalpodles/board-planner/commit/625091773a9ec39fe02cbe3728471cd9d4fbdee3))
* Title Case for every label, Sign Out, confirmations that say what goes, one ellipsis (BP-1215) ([#865](https://github.com/rafalpodles/board-planner/issues/865)) ([fc3279f](https://github.com/rafalpodles/board-planner/commit/fc3279fd76aea328c0e97613f1ec70f670aeb8fd))
* Users, Audit, My Tasks and the PM page on the shared frame, with a styled Checkbox, file picker and Integrations switches (BP-1218, BP-1210) ([#868](https://github.com/rafalpodles/board-planner/issues/868)) ([b5693b2](https://github.com/rafalpodles/board-planner/commit/b5693b2c0d32323142cb641f53f13ceaa631c23a))


### Bug Fixes

* a big board loads a small compressed list, and a slow load is no longer thrown away (BP-1230, BP-1229) ([#873](https://github.com/rafalpodles/board-planner/issues/873)) ([1501dd7](https://github.com/rafalpodles/board-planner/commit/1501dd7c1915d7433b2c6a3faa84b7cd05aacb3e))
* card menu width, PM list markers and the fleet table, with the docs capture that showed them (BP-1132, BP-1233) ([#877](https://github.com/rafalpodles/board-planner/issues/877)) ([fc9deb1](https://github.com/rafalpodles/board-planner/commit/fc9deb1e2312725d2ec9f2202edccf30545558f0))
* covered controls, one page gutter and one dialog footer, from a second look at every screen (BP-1231) ([#876](https://github.com/rafalpodles/board-planner/issues/876)) ([f5a2bf9](https://github.com/rafalpodles/board-planner/commit/f5a2bf9cfe2cbaf6c53f6d38ff7e3030dfaba2a0))
* refuse to install on a Node older than 26.15.1, CVE-2026-143945 (BP-1195) ([#849](https://github.com/rafalpodles/board-planner/issues/849)) ([d37029b](https://github.com/rafalpodles/board-planner/commit/d37029b1362ce3c4a5bbe0f494c9512e86f39b1f))
* the sidebar fades its bottom edge while its nav scrolls further (BP-1199) ([#855](https://github.com/rafalpodles/board-planner/issues/855)) ([decca56](https://github.com/rafalpodles/board-planner/commit/decca561d251820a42fbfaacdca58d9cc9f007dd))
* **worker:** give the integration tests 30 s, so the Intel fallback runner does not time them out (BP-1219) ([#867](https://github.com/rafalpodles/board-planner/issues/867)) ([e162b91](https://github.com/rafalpodles/board-planner/commit/e162b917467b7d9ec6ade606ed4e897a6ecdd96f))

## [1.18.0](https://github.com/rafalpodles/board-planner/compare/v1.17.0...v1.18.0) (2026-12-17)


### Features

* a "Set up with your coding agent" screen with one prompt and a live checklist (BP-1154) ([#803](https://github.com/rafalpodles/board-planner/issues/803)) ([f2c6512](https://github.com/rafalpodles/board-planner/commit/f2c65123a752882cead478f8395058446861c606))
* a Railway healthcheck, so a deploy whose boot fails leaves the old one serving (BP-1194) ([#844](https://github.com/rafalpodles/board-planner/issues/844)) ([1a73a52](https://github.com/rafalpodles/board-planner/commit/1a73a5283871c4837aa5180e1c9fb3f78ce5f772))
* assign, move and retype a linked task from its row (BP-1187) ([#834](https://github.com/rafalpodles/board-planner/issues/834)) ([7e7f343](https://github.com/rafalpodles/board-planner/commit/7e7f34310d9fab88b91e1915f925b939df53c68e))
* data migrations run themselves at boot, once each, recorded in the database (BP-1189) ([#841](https://github.com/rafalpodles/board-planner/issues/841)) ([cf2cd48](https://github.com/rafalpodles/board-planner/commit/cf2cd483c7efbe6f96f5f76eb892ae07c15d4818))
* edit and delete the tasks you created, as permissions a role can hold (BP-1184) ([#823](https://github.com/rafalpodles/board-planner/issues/823)) ([7bb792f](https://github.com/rafalpodles/board-planner/commit/7bb792f0c9f3d51fb8f479b42fb5c4d3d17697d7))
* edit, move, archive and hand on the tasks assigned to you, as a permission a role can hold (BP-1185) ([#825](https://github.com/rafalpodles/board-planner/issues/825)) ([96cdc85](https://github.com/rafalpodles/board-planner/commit/96cdc85612276b4104e813c9fbcc6cf74975332e))
* import a project export into an organisation as a new project (BP-1012) ([#845](https://github.com/rafalpodles/board-planner/issues/845)) ([810cd8e](https://github.com/rafalpodles/board-planner/commit/810cd8e5ce152f7e5db9a56c31b25696340b4036))
* PM proposals, a board change applied on a person's confirmation (BP-1174) ([#837](https://github.com/rafalpodles/board-planner/issues/837)) ([cad0e87](https://github.com/rafalpodles/board-planner/commit/cad0e87e3fd9271d99b07c4b95b435cfa5c8e03e))
* PM tools for columns, categories and fields, through proposals (BP-1175) ([#838](https://github.com/rafalpodles/board-planner/issues/838)) ([f6b8602](https://github.com/rafalpodles/board-planner/commit/f6b86025c481fa1edc2e514ff4f0d26529398bc3))
* SETUP_GUIDE=off turns the setup guide off for the whole instance (BP-1166) ([#810](https://github.com/rafalpodles/board-planner/issues/810)) ([9deb0a8](https://github.com/rafalpodles/board-planner/commit/9deb0a8b75041c8b04cc5c5dd11fca2f5da3b558))
* the coding-agent setup is where a board starts and where a new person lands (BP-1155) ([#839](https://github.com/rafalpodles/board-planner/issues/839)) ([d383d48](https://github.com/rafalpodles/board-planner/commit/d383d48aac78fa7b3c72571f117fab9f8181f969))
* the four remaining migration scripts run themselves as data migrations (BP-1193) ([#843](https://github.com/rafalpodles/board-planner/issues/843)) ([a8cbca4](https://github.com/rafalpodles/board-planner/commit/a8cbca496293413f04e10b2d35814fced98f2bfa))


### Bug Fixes

* a cleared connection pool and an outage in mcp-test answer 503 (BP-1177) ([#827](https://github.com/rafalpodles/board-planner/issues/827)) ([4c034a8](https://github.com/rafalpodles/board-planner/commit/4c034a86030f39a94f5e01a29076d3965a2b2d0a))
* a machine credential may not open a webhook, a team channel or another token (BP-1151) ([#830](https://github.com/rafalpodles/board-planner/issues/830)) ([62fa594](https://github.com/rafalpodles/board-planner/commit/62fa59445d15d844e1d1b8a33bfac0a6228a23f4))
* a token or MCP connection only takes access away, and moves repositories only while workers are off (BP-1186) ([#842](https://github.com/rafalpodles/board-planner/issues/842)) ([dafd546](https://github.com/rafalpodles/board-planner/commit/dafd54649a34f4e0aaacec3bcb1c870287ff6b32))
* **menubar:** reuse only a checkout the app cloned, of the board's repository (BP-1157) ([#831](https://github.com/rafalpodles/board-planner/issues/831)) ([ad9f5d3](https://github.com/rafalpodles/board-planner/commit/ad9f5d30fbcabc57be259b9415b1ba53be9fcca9))
* refusals name the permission a role lacks, not the owner (BP-1183) ([#826](https://github.com/rafalpodles/board-planner/issues/826)) ([ceb648b](https://github.com/rafalpodles/board-planner/commit/ceb648b2b64619d027bbd396f9a8fbd1af733c67))
* removing a field option takes it off every task that held it (BP-1159) ([#829](https://github.com/rafalpodles/board-planner/issues/829)) ([c64488f](https://github.com/rafalpodles/board-planner/commit/c64488f19317a00d434827c20fab62784ab08790))
* the task screen names a checkout that cannot run its agent's build or test gate (BP-1165) ([#840](https://github.com/rafalpodles/board-planner/issues/840)) ([21f110a](https://github.com/rafalpodles/board-planner/commit/21f110a132c261c736bcd8b61e87d4815786f4bc))

## [1.17.0](https://github.com/rafalpodles/board-planner/compare/v1.16.0...v1.17.0) (2026-12-09)


### Features

* custom project roles built from permissions, on Pro (BP-1181) ([#822](https://github.com/rafalpodles/board-planner/issues/822)) ([d1581e6](https://github.com/rafalpodles/board-planner/commit/d1581e663291ca257ad9e2139384d36463adf102))
* viewer and commenter project roles, every control gated on its permission (BP-1180) ([#821](https://github.com/rafalpodles/board-planner/issues/821)) ([92cc1cf](https://github.com/rafalpodles/board-planner/commit/92cc1cfcc485d7c09441eea1c8a7776df8971dfb))


### Bug Fixes

* a third party's refusal is not reported as this instance's database outage (BP-1176) ([#818](https://github.com/rafalpodles/board-planner/issues/818)) ([e0f1913](https://github.com/rafalpodles/board-planner/commit/e0f191321e2389fd1a29cefcb1e02f6c38269f55))
* AI triage hides a settled or applied suggestion (BP-1171) ([#816](https://github.com/rafalpodles/board-planner/issues/816)) ([9323ff5](https://github.com/rafalpodles/board-planner/commit/9323ff5f6b0bcfe7b690b4ceee85403fdb0ec1ce))

## [1.16.0](https://github.com/rafalpodles/board-planner/compare/v1.15.0...v1.16.0) (2026-12-06)


### Features

* a board card names its parent by title above its own (BP-1168) ([#812](https://github.com/rafalpodles/board-planner/issues/812)) ([78e3068](https://github.com/rafalpodles/board-planner/commit/78e30684e55563816c7ccbf6425866b04aeef50c))
* Linked work rows name the assignee, and a child can choose or drop its parent (BP-1170) ([#814](https://github.com/rafalpodles/board-planner/issues/814)) ([2ad524d](https://github.com/rafalpodles/board-planner/commit/2ad524d6fe020f813f01e5d123804c9b731ec4a9))


### Bug Fixes

* a task link in markdown opens the task the way Linked work does (BP-1162) ([#806](https://github.com/rafalpodles/board-planner/issues/806)) ([760ad2d](https://github.com/rafalpodles/board-planner/commit/760ad2d4e8b2716479fef10335342de1631ce54a))
* **deps:** bump mongoose, cross-spawn and ws past new advisories (BP-1167) ([#811](https://github.com/rafalpodles/board-planner/issues/811)) ([d6cb629](https://github.com/rafalpodles/board-planner/commit/d6cb629f48bf25d4a3543119a45034601e2b55bd))
* no em dash in any text the app shows (BP-1169) ([#813](https://github.com/rafalpodles/board-planner/issues/813)) ([8140e49](https://github.com/rafalpodles/board-planner/commit/8140e49e13ff1af19aa51996ac861ccb9afc326f))
* **worker:** a checkout without npm scripts keeps the build and test gates off its board, not the board off the machine (BP-1164) ([#809](https://github.com/rafalpodles/board-planner/issues/809)) ([b78fc41](https://github.com/rafalpodles/board-planner/commit/b78fc41856015dc7682e24712c5d12b170984a77))

## [1.15.0](https://github.com/rafalpodles/board-planner/compare/v1.14.0...v1.15.0) (2026-11-29)


### Features

* accept a hand-over somebody else made, and a write that hands a task over says whether it will run (BP-420) ([#800](https://github.com/rafalpodles/board-planner/issues/800)) ([793e0c6](https://github.com/rafalpodles/board-planner/commit/793e0c6c81ec983442fd8b696c98cd4789a8d57e))
* linked work names each related task's type (BP-1161) ([#805](https://github.com/rafalpodles/board-planner/issues/805)) ([f5c2ecd](https://github.com/rafalpodles/board-planner/commit/f5c2ecdb3c77f94dc59b9b2c39ebdb6b09f24ec2))
* **mcp:** cover what the REST API allows a machine credential — projects, people, agents, board setup, AI and the PM (BP-1150) ([#801](https://github.com/rafalpodles/board-planner/issues/801)) ([7565963](https://github.com/rafalpodles/board-planner/commit/756596361bcb8be4c094a5e979bdf600d7f5dc7e))
* **menubar:** connect this Mac from the terminal with --connect (BP-1153) ([#802](https://github.com/rafalpodles/board-planner/issues/802)) ([91c0d3a](https://github.com/rafalpodles/board-planner/commit/91c0d3a0d83b8e7f3826a84805e4829e848b0c7d))
* owners confirm before saving their own No access on a board (BP-848) ([#795](https://github.com/rafalpodles/board-planner/issues/795)) ([e68dc72](https://github.com/rafalpodles/board-planner/commit/e68dc72f2eca1e84f47c45edb6905b05bee7522c))
* **worker:** the agent's steps and the reviewer read with the home shut on every project (BP-307) ([#796](https://github.com/rafalpodles/board-planner/issues/796)) ([1d29af0](https://github.com/rafalpodles/board-planner/commit/1d29af02fd27107fd60552a28cdc5e5ecb3e8594))


### Bug Fixes

* **deps:** bump mongoose to 9.11.4 past two high advisories (BP-1148) ([#799](https://github.com/rafalpodles/board-planner/issues/799)) ([3ba02d1](https://github.com/rafalpodles/board-planner/commit/3ba02d149bed83c0a967dafe4384cf20ed4fedea))
* **deps:** bump next to 16.4.5, nodemailer to 10.4.0 and transitive leaves past new advisories (BP-1142) ([#792](https://github.com/rafalpodles/board-planner/issues/792)) ([3a07aa1](https://github.com/rafalpodles/board-planner/commit/3a07aa120cb6864e03a5d802f2bf24ad53195302))
* refuse to install on a Node older than 26.12.1, CVE-2026-111497 (BP-1160) ([#804](https://github.com/rafalpodles/board-planner/issues/804)) ([b13a174](https://github.com/rafalpodles/board-planner/commit/b13a174ee8c12fa856c8cc2173a8a35fc9debfc4))

## [1.14.0](https://github.com/rafalpodles/board-planner/compare/v1.13.0...v1.14.0) (2026-11-09)


### Features

* an organisation on Pro sends its mail through its own SMTP server (BP-899) ([#782](https://github.com/rafalpodles/board-planner/issues/782)) ([73416e1](https://github.com/rafalpodles/board-planner/commit/73416e1b622db9c3e22ca968a3fdff7891e39662))
* record where each new organisation came from (BP-1135) ([#786](https://github.com/rafalpodles/board-planner/issues/786)) ([3324d70](https://github.com/rafalpodles/board-planner/commit/3324d7074e41c61539547eb6bc5cdf8bfcc4e8f1))
* Settings → Machines leads with connecting a Mac through Homebrew (BP-1133) ([#780](https://github.com/rafalpodles/board-planner/issues/780)) ([554948c](https://github.com/rafalpodles/board-planner/commit/554948c5969fa1ff4868de162a6250a4c8ec42d0))
* the task screen says when none of your machines can run the coding CLI its agent needs (BP-1094) ([#788](https://github.com/rafalpodles/board-planner/issues/788)) ([12e64ec](https://github.com/rafalpodles/board-planner/commit/12e64ec866302e7104fac67a7f9f3c0fcea270d9))


### Bug Fixes

* **menubar:** a relaunch during device approval resumes polling, and the wait can be cancelled (BP-1097) ([#785](https://github.com/rafalpodles/board-planner/issues/785)) ([c3f9b75](https://github.com/rafalpodles/board-planner/commit/c3f9b75fe370e94ed90ae61991b32339a77ec60b))
* **release:** build each Docker platform on its own runner, and fail loudly when no image is published (BP-1137) ([#791](https://github.com/rafalpodles/board-planner/issues/791)) ([46f736d](https://github.com/rafalpodles/board-planner/commit/46f736da69f217e1032ff7f42ce2326ecac4bc8e))
* **worker:** a Codex step is no longer told it has no shell, so it reads the repository (BP-1138) ([#789](https://github.com/rafalpodles/board-planner/issues/789)) ([1e16d1e](https://github.com/rafalpodles/board-planner/commit/1e16d1ea4db811f40bfc5b9f446c87bb03b85f91))

## [1.13.0](https://github.com/rafalpodles/board-planner/compare/v1.12.1...v1.13.0) (2026-11-04)


### Features

* a settings hold is visible on the machine — the fleet screen and the menubar name the held agent and why (BP-1119) ([#774](https://github.com/rafalpodles/board-planner/issues/774)) ([2b5052e](https://github.com/rafalpodles/board-planner/commit/2b5052ea35be4378b57a11c3730e129befe7947f))
* **menubar:** the app ships as Board Planner Worker.app with the brand icon (BP-1130) ([#778](https://github.com/rafalpodles/board-planner/issues/778)) ([69fa259](https://github.com/rafalpodles/board-planner/commit/69fa25953848f59ab82d663cffb5005554ba9b3c))
* quieter board chrome with Geist type and compact cards (BP-1129) ([#777](https://github.com/rafalpodles/board-planner/issues/777)) ([30e8787](https://github.com/rafalpodles/board-planner/commit/30e878719b4d6d821e0d6a5d48cac7dd8c259310))

## [1.12.1](https://github.com/rafalpodles/board-planner/compare/v1.12.0...v1.12.1) (2026-11-03)


### Bug Fixes

* a task whose queued auto-merge lands moves to done, and one closed unmerged says so (BP-1128) ([#775](https://github.com/rafalpodles/board-planner/issues/775)) ([a8f5868](https://github.com/rafalpodles/board-planner/commit/a8f58680eaedf407165e47f2663c6fe6f470c278))
* **e2e:** flaky tests are listed in the CI summary, and four are fixed by cause (BP-1086) ([#772](https://github.com/rafalpodles/board-planner/issues/772)) ([9f83786](https://github.com/rafalpodles/board-planner/commit/9f837860c7a50827b7b1256efe5f1740eebf8f17))

## [1.12.0](https://github.com/rafalpodles/board-planner/compare/v1.11.0...v1.12.0) (2026-11-03)


### Features

* **menubar:** a fault that aged out of the icon leaves a caption saying when (BP-633) ([#765](https://github.com/rafalpodles/board-planner/issues/765)) ([ce7f6a6](https://github.com/rafalpodles/board-planner/commit/ce7f6a61820d86c8659ed94347ab013d1dba459b))


### Bug Fixes

* the worker takes a task through to a merge (BP-1127) ([#770](https://github.com/rafalpodles/board-planner/issues/770)) ([202dd42](https://github.com/rafalpodles/board-planner/commit/202dd42e04547500a02e7b4cd90e5ceb09330d6f))

## [1.11.0](https://github.com/rafalpodles/board-planner/compare/v1.10.0...v1.11.0) (2026-11-02)


### Features

* a list closing a title links the pull request to every task it names (BP-635) ([#758](https://github.com/rafalpodles/board-planner/issues/758)) ([f238489](https://github.com/rafalpodles/board-planner/commit/f2384892917a025e0f6f6d376340829926495f3a))
* import a Trello board from its JSON export (BP-866) ([#755](https://github.com/rafalpodles/board-planner/issues/755)) ([5c4ce81](https://github.com/rafalpodles/board-planner/commit/5c4ce81abb0f5396255b541858d91de64c8c9f86))
* **worker:** a settings fault fails one task and holds its agent instead of failing the queue (BP-1117) ([#753](https://github.com/rafalpodles/board-planner/issues/753)) ([ab540c1](https://github.com/rafalpodles/board-planner/commit/ab540c12610fea53374e6c07a82a73c93cbd9a02))


### Bug Fixes

* a finished import says so, with how many tasks came in (BP-1121) ([#760](https://github.com/rafalpodles/board-planner/issues/760)) ([dcb82e7](https://github.com/rafalpodles/board-planner/commit/dcb82e775332a1dc7552313311d3f48122ecf395))
* a finished Trello card reaches a done column, and a disabled Import says why (BP-1120) ([#759](https://github.com/rafalpodles/board-planner/issues/759)) ([ea64af4](https://github.com/rafalpodles/board-planner/commit/ea64af4edfa69fe4786e1e45bddfcf8ae93df3ab))
* a machine signed in only to Codex takes the tasks that run on Codex, and a Codex step runs on Codex (BP-1125) ([#764](https://github.com/rafalpodles/board-planner/issues/764)) ([0e882e7](https://github.com/rafalpodles/board-planner/commit/0e882e719959634e7a8763b2d423f37655b79c13))
* an assignee a board cannot take gets one answer, whether or not the account exists (BP-513) ([#761](https://github.com/rafalpodles/board-planner/issues/761)) ([273ddbe](https://github.com/rafalpodles/board-planner/commit/273ddbedc2c40529837040176650c64b53433d31))
* resending a task's assignee neither notifies nor re-watches them (BP-1122) ([#763](https://github.com/rafalpodles/board-planner/issues/763)) ([e137970](https://github.com/rafalpodles/board-planner/commit/e137970bcec7e0624e2314ac2acc30e18da1db87))
* the sidebar's keyboard reaches a project row's links, and e2e covers the BP-1075 leftovers (BP-1090) ([#754](https://github.com/rafalpodles/board-planner/issues/754)) ([7ee933f](https://github.com/rafalpodles/board-planner/commit/7ee933fbcf751e605f7231efa110efd61cb8838c))
* **worker:** a claude with no login stops the machine's claims instead of spending attempts (BP-1077) ([#762](https://github.com/rafalpodles/board-planner/issues/762)) ([303e8ab](https://github.com/rafalpodles/board-planner/commit/303e8ab745a3af5aea0b3ca6c27a2e2a4c372001))

## [1.10.0](https://github.com/rafalpodles/board-planner/compare/v1.9.0...v1.10.0) (2026-11-01)


### Features

* a GitLab token is checked before it is stored, and a board's owners are told a week before a token expires (BP-1109) ([#743](https://github.com/rafalpodles/board-planner/issues/743)) ([e1b8c4a](https://github.com/rafalpodles/board-planner/commit/e1b8c4a9e6298419ef8aa9339cf96bdd0d87c3e5))
* a mention is a pill naming the person, and the PM chat offers @ people and task keys (BP-1105, BP-1106) ([#739](https://github.com/rafalpodles/board-planner/issues/739)) ([268e121](https://github.com/rafalpodles/board-planner/commit/268e1216afc89fd1e0abccb19381bb0b175d1e92))
* a mention pill names the person, and the reader's own mentions stand out (BP-1112) ([#744](https://github.com/rafalpodles/board-planner/issues/744)) ([027345a](https://github.com/rafalpodles/board-planner/commit/027345adf773138c791c01c278be5d65976dcbfc))
* a project names its own install, build and test commands for the worker's gates (BP-985) ([#750](https://github.com/rafalpodles/board-planner/issues/750)) ([d8a1dc0](https://github.com/rafalpodles/board-planner/commit/d8a1dc0122b20e1bebee01551f226906fc62661c))
* a project that lists several repositories is claimed only by a machine holding all of them (BP-1070) ([#720](https://github.com/rafalpodles/board-planner/issues/720)) ([070e725](https://github.com/rafalpodles/board-planner/commit/070e725cc21859970bcfcc0971e3a5538e3069b9))
* a rejected GitHub token stops the sync quietly and says so in settings and on the board (BP-1108) ([#741](https://github.com/rafalpodles/board-planner/issues/741)) ([add4f08](https://github.com/rafalpodles/board-planner/commit/add4f08489db79c2045ecc863053f9aaee215b9f))
* a step and the review gate choose the coding CLI they run on, and the claim respects what a machine can run (BP-987) ([#734](https://github.com/rafalpodles/board-planner/issues/734)) ([b7832b6](https://github.com/rafalpodles/board-planner/commit/b7832b6713bbc5c3f1a2c3491ff7a46a39582352))
* a task names the repository it changes, and a machine takes only its own repository's tasks (BP-1066) ([#719](https://github.com/rafalpodles/board-planner/issues/719)) ([ce9eeda](https://github.com/rafalpodles/board-planner/commit/ce9eeda9e2b56c71523c65f02afc02c87e892ef1))
* an HTML file can be attached to a task, served only as a download (BP-1062) ([#713](https://github.com/rafalpodles/board-planner/issues/713)) ([8781507](https://github.com/rafalpodles/board-planner/commit/878150743bd9b7590bbc8695d9a2bebe89d22cbe))
* initials avatars take a colour from the person's username (BP-1063) ([#715](https://github.com/rafalpodles/board-planner/issues/715)) ([067570c](https://github.com/rafalpodles/board-planner/commit/067570cca6f5a61ff97a92d1e376e0799f9831c0))
* login.board-planner.com/?start is the sign-up, straight to creating an organisation (BP-1079) ([#733](https://github.com/rafalpodles/board-planner/issues/733)) ([eb4066e](https://github.com/rafalpodles/board-planner/commit/eb4066e9f8cea8ad790864e2694e17b3a0026967))
* **menubar:** a branded panel, status icon, Connect flow and Preferences (BP-1096) ([#736](https://github.com/rafalpodles/board-planner/issues/736)) ([dff1302](https://github.com/rafalpodles/board-planner/commit/dff1302fa77d275fe0ca605e60968c7ab7beb263))
* PM agent answers stream to the chat while the model is writing them (BP-1037) ([#718](https://github.com/rafalpodles/board-planner/issues/718)) ([91e56cb](https://github.com/rafalpodles/board-planner/commit/91e56cbf6a2553c74d86f61296473a2ed6960ec8))
* Settings → Integrations lists, adds, renames and removes a project's additional repositories (BP-1069) ([#725](https://github.com/rafalpodles/board-planner/issues/725)) ([7329626](https://github.com/rafalpodles/board-planner/commit/7329626b59c666b785922f38e6dd7d5137da92c7))
* the bell, mail, History and PM chips name people, and copying a mention keeps it a mention (BP-1113) ([#745](https://github.com/rafalpodles/board-planner/issues/745)) ([4c4a4a2](https://github.com/rafalpodles/board-planner/commit/4c4a4a2c82ad4c374f074c24683e0dc9234000fa))
* the GitHub and GitLab syncs read every repository of a project that lists several (BP-1068) ([#727](https://github.com/rafalpodles/board-planner/issues/727)) ([f546f7e](https://github.com/rafalpodles/board-planner/commit/f546f7e67d1864595102507ac42bbadba7074122))
* the platform's organisation list names each organisation's last use (BP-1115) ([#748](https://github.com/rafalpodles/board-planner/issues/748)) ([d8e2126](https://github.com/rafalpodles/board-planner/commit/d8e212680a6641de52aa23ea781ad5b22bcb47ce))
* the worker binds every repository of a project and reports a binding state per checkout (BP-1067) ([#721](https://github.com/rafalpodles/board-planner/issues/721)) ([b3b31ab](https://github.com/rafalpodles/board-planner/commit/b3b31ab01c74d2134c05729163fc14ca7134ff5b))
* the worker can run a step and the review gate on the Codex CLI (BP-987) ([#731](https://github.com/rafalpodles/board-planner/issues/731)) ([a8c88b5](https://github.com/rafalpodles/board-planner/commit/a8c88b532e698d2b1657baf1dba3d7b3668f29e5))
* the worker runs a task in one worktree per repository of its project (BP-1072) ([#722](https://github.com/rafalpodles/board-planner/issues/722)) ([6beeeb1](https://github.com/rafalpodles/board-planner/commit/6beeeb1af4548955b1c78d6d1e8ab3f4063fbe57))
* the worker says it can run several repositories, and a pull request carries the agent's summary only when no private prose could be in it (BP-1073) ([#724](https://github.com/rafalpodles/board-planner/issues/724)) ([dba48b0](https://github.com/rafalpodles/board-planner/commit/dba48b0fc6917237864c20f314b21a25a847fad9))
* **worker:** a checkout that needs a newer Node than its gates would have is not claimed from (BP-1101) ([#738](https://github.com/rafalpodles/board-planner/issues/738)) ([9ee3d15](https://github.com/rafalpodles/board-planner/commit/9ee3d15107e063b9c7a8d10d2f1f7aed56d895d7))


### Bug Fixes

* a body too costly to parse is shown as text instead of taking the task page down (BP-1107) ([#740](https://github.com/rafalpodles/board-planner/issues/740)) ([afac289](https://github.com/rafalpodles/board-planner/commit/afac289717c6f13ed3af72509cda1ed98a59835b))
* a dismissed triage suggestion stays dismissed when an earlier read of the task lands after it (BP-1074) ([#729](https://github.com/rafalpodles/board-planner/issues/729)) ([3cb5cb6](https://github.com/rafalpodles/board-planner/commit/3cb5cb6a1c3a440f961a77988027b24fe6cafcd6))
* **deps:** next 16.4.3, undici, body-parser and zod 4 for the October advisories (BP-1110) ([#742](https://github.com/rafalpodles/board-planner/issues/742)) ([630e545](https://github.com/rafalpodles/board-planner/commit/630e545575f257f94a00d2d1d81f10a2192bb7a1))
* inline code is a badge without backticks, and the markdown editor's label names its field (BP-1064, BP-1060) ([#726](https://github.com/rafalpodles/board-planner/issues/726)) ([d46953e](https://github.com/rafalpodles/board-planner/commit/d46953efe60dff152ac6597be59ac4cac261bee6))
* MCP Apps views render when the host does not forward the result's _meta (BP-1114) ([#747](https://github.com/rafalpodles/board-planner/issues/747)) ([83264b1](https://github.com/rafalpodles/board-planner/commit/83264b14e3bcd2e9a90f92cbabf3a67c3648b41f))
* **menubar:** the menu bar window follows its content and the panel is opaque (BP-1096) ([#737](https://github.com/rafalpodles/board-planner/issues/737)) ([7af5678](https://github.com/rafalpodles/board-planner/commit/7af56789277d6207500f5c9e33c8d7435ceffa93))
* **menubar:** the push probe targets a new branch so a checkout behind origin is not refused (BP-1076) ([#730](https://github.com/rafalpodles/board-planner/issues/730)) ([2db0342](https://github.com/rafalpodles/board-planner/commit/2db0342ba32aac6997e37facade9b49478a7d63a))
* only the board's owner may delete a sprint (BP-247) ([#732](https://github.com/rafalpodles/board-planner/issues/732)) ([15bc5c0](https://github.com/rafalpodles/board-planner/commit/15bc5c08b4aedf713c1bec8ed86adb839af43890))

## [1.9.0](https://github.com/rafalpodles/board-planner/compare/v1.8.0...v1.9.0) (2026-10-16)


### Features

* /api/version and the running version shown in Settings → Organisation (BP-723) ([#677](https://github.com/rafalpodles/board-planner/issues/677)) ([365c49e](https://github.com/rafalpodles/board-planner/commit/365c49e77b01c8eced3bd5d382c9eaaeb77cbf77))
* a file goes with the last task, comment or board that names it (BP-1054) ([#701](https://github.com/rafalpodles/board-planner/issues/701)) ([537b22e](https://github.com/rafalpodles/board-planner/commit/537b22e44ed48fd1536bf310a04a6ecea6ec4d92))
* a project lists its repositories, the first mirroring repositoryUrl (BP-986) ([#712](https://github.com/rafalpodles/board-planner/issues/712)) ([200f078](https://github.com/rafalpodles/board-planner/commit/200f078263d39d30a1e86b6aaeee92c0a8208362))
* a project owner exports one project, with its history and files, as one file (BP-1011) ([#675](https://github.com/rafalpodles/board-planner/issues/675)) ([3b79216](https://github.com/rafalpodles/board-planner/commit/3b79216d98683528366a0249cebe6f92e1b39f36))
* a setup guide in the sidebar for a board's owner (BP-1034) ([#665](https://github.com/rafalpodles/board-planner/issues/665)) ([100c007](https://github.com/rafalpodles/board-planner/commit/100c00795441d4b3924d425ad0056ded37019fbf))
* add Lost card recovery for missing pages (BP-262) ([#667](https://github.com/rafalpodles/board-planner/issues/667)) ([0fd5a15](https://github.com/rafalpodles/board-planner/commit/0fd5a15f2b2b926b9e46f59f7d12fe51724e597e))
* AI status summaries, standup, sprint and project, around figures the board counts (BP-870) ([#709](https://github.com/rafalpodles/board-planner/issues/709)) ([d4f59cd](https://github.com/rafalpodles/board-planner/commit/d4f59cd3423819c485e64b56ce3e82f0080d3985))
* AI triage suggests an assignee, category and choice fields on a new task, shown or applied with an undo (BP-871) ([#710](https://github.com/rafalpodles/board-planner/issues/710)) ([6a7ad42](https://github.com/rafalpodles/board-planner/commit/6a7ad42dc4d67cd902b4ed091f550023bed056ae))
* an admin can delete a worker that has gone quiet from the fleet console (BP-1040) ([#673](https://github.com/rafalpodles/board-planner/issues/673)) ([f6140e4](https://github.com/rafalpodles/board-planner/commit/f6140e49a96dc1af8279c71bd2f8016fffdea7d7))
* an administrator lists the largest uploaded files and deletes them to free space (BP-1025) ([#692](https://github.com/rafalpodles/board-planner/issues/692)) ([74f9aaf](https://github.com/rafalpodles/board-planner/commit/74f9aaf4d1931da280191770534f00634731b23a))
* an import engine that writes quietly, updates on a re-run and reports what it could not carry over (BP-863) ([#699](https://github.com/rafalpodles/board-planner/issues/699)) ([a7ce2ee](https://github.com/rafalpodles/board-planner/commit/a7ce2ee001406168590b1ca80d0438a01914c76b))
* an import's parents and blockers become links on the board (BP-1059) ([#705](https://github.com/rafalpodles/board-planner/issues/705)) ([31f4eeb](https://github.com/rafalpodles/board-planner/commit/31f4eeb8ec83e1570ac5e9332e9ba826c1369495))
* audit logs filter, page by cursor and export as CSV or NDJSON (BP-860) ([#696](https://github.com/rafalpodles/board-planner/issues/696)) ([f6a8f1b](https://github.com/rafalpodles/board-planner/commit/f6a8f1b426c538bad3115f847da4e3c466e5d1f7))
* CSV import with a column-mapping step, on the import engine (BP-864) ([#703](https://github.com/rafalpodles/board-planner/issues/703)) ([e51784b](https://github.com/rafalpodles/board-planner/commit/e51784b36691492559b308104e9f18515001f4ad))
* CSV presets for Asana, GitHub Projects and OpenProject exports (BP-964) ([#706](https://github.com/rafalpodles/board-planner/issues/706)) ([fe1df83](https://github.com/rafalpodles/board-planner/commit/fe1df83ab2d26e8356e213c7ed6fee875af2d8ad))
* deleting an account removes its personal agents, the export is complete and the decision panel names a deleted user (BP-1036) ([#676](https://github.com/rafalpodles/board-planner/issues/676)) ([b4fc7e7](https://github.com/rafalpodles/board-planner/commit/b4fc7e7a4da376409a7000d824070ba7bed88219))
* DORA on Insights from GitHub deployments read into a store by the sync (BP-878) ([#700](https://github.com/rafalpodles/board-planner/issues/700)) ([baa64ce](https://github.com/rafalpodles/board-planner/commit/baa64ce5b9d1d6cb1bb5363e21c02f40e1819d94))
* duplicate detection ranks a lexical shortlist with one model call, on a new task and on demand (BP-872) ([#711](https://github.com/rafalpodles/board-planner/issues/711)) ([6b8d248](https://github.com/rafalpodles/board-planner/commit/6b8d248994f6903e4c9794198a13f5e060ba479c))
* every comment and history entry says where it came from (BP-824) ([#695](https://github.com/rafalpodles/board-planner/issues/695)) ([75b33b5](https://github.com/rafalpodles/board-planner/commit/75b33b524ffb08ef8943409fb15fb407928611cf))
* guided new-project wizard that creates the board with its workflow, fields and people in one request (BP-199) ([#670](https://github.com/rafalpodles/board-planner/issues/670)) ([951c99b](https://github.com/rafalpodles/board-planner/commit/951c99b616856f46b30070dc9e674aef334667a7))
* insights route with lead time, cycle time, throughput and aging WIP behind reports.insights (BP-877) ([#691](https://github.com/rafalpodles/board-planner/issues/691)) ([8665ad8](https://github.com/rafalpodles/board-planner/commit/8665ad866605c2a8b1d6942b3905affff4791e59))
* Jira import from its CSV, Excel and XML exports (BP-683) ([#704](https://github.com/rafalpodles/board-planner/issues/704)) ([86a5bc7](https://github.com/rafalpodles/board-planner/commit/86a5bc735ee42b90c40add9b8c04653967ffea63))
* licence notices in the image and the menu bar app, an SBOM with each release and a SECURITY.md (BP-944) ([#686](https://github.com/rafalpodles/board-planner/issues/686)) ([0eab604](https://github.com/rafalpodles/board-planner/commit/0eab6044b7e34dd804ec38d923c4154d5b2f9cef))
* link previews with a branded image and the task key, on the organisation's own host (BP-1058) ([#702](https://github.com/rafalpodles/board-planner/issues/702)) ([4cbd67b](https://github.com/rafalpodles/board-planner/commit/4cbd67ba42533a00a91c14cf3009cf4b7fde9c02))
* release notes from finished tasks and merged pull requests, behind ai.release_notes (BP-869) ([#707](https://github.com/rafalpodles/board-planner/issues/707)) ([03db31f](https://github.com/rafalpodles/board-planner/commit/03db31ffb99a39facd6cb359fc372f2584b669e3))
* status history that answers when a task started and finished, with a project on each activity row and an index (BP-876) ([#682](https://github.com/rafalpodles/board-planner/issues/682)) ([98ecfae](https://github.com/rafalpodles/board-planner/commit/98ecfaee2ba67b0a54cccae8b154c9bed9785a65))
* stored secrets sealed under the instance key or in the clear are refused, and the reseal machinery is removed (BP-900) ([#693](https://github.com/rafalpodles/board-planner/issues/693)) ([a92540a](https://github.com/rafalpodles/board-planner/commit/a92540a937caddafd6b9ccadbaae7032d44640aa))
* the backup service's deploy settings as Railway Infrastructure as Code (BP-1004) ([#688](https://github.com/rafalpodles/board-planner/issues/688)) ([1133e57](https://github.com/rafalpodles/board-planner/commit/1133e57bb39ac40ee0aec925ba24a4dc3b7f2064))
* the Insights page, Pro, with a sample and the upsell on Free (BP-879) ([#694](https://github.com/rafalpodles/board-planner/issues/694)) ([6f326f0](https://github.com/rafalpodles/board-planner/commit/6f326f0ea7682da2091153ccc1583f34520b3531))
* the sidebar shows the machines, what each is working on, and which have gone quiet (BP-252) ([#697](https://github.com/rafalpodles/board-planner/issues/697)) ([d2dc1c3](https://github.com/rafalpodles/board-planner/commit/d2dc1c33506b68ce6ffcd337d7c33a63f745a4b5))


### Bug Fixes

* a Stop pressed before the PM turn has taken its lock is asked again once it has (BP-1029) ([#674](https://github.com/rafalpodles/board-planner/issues/674)) ([81f760f](https://github.com/rafalpodles/board-planner/commit/81f760fcc5c560ce7fafc1bd652968f254820ebb))
* a worker's claim, a release and a lease expiry write a status_changed row (BP-1045) ([#683](https://github.com/rafalpodles/board-planner/issues/683)) ([380ef36](https://github.com/rafalpodles/board-planner/commit/380ef3633780b532a7914c8c40b39e0b94141ae1))
* an IPv6 client is throttled by its /64, not by its full address (BP-1046) ([#685](https://github.com/rafalpodles/board-planner/issues/685)) ([16b21f5](https://github.com/rafalpodles/board-planner/commit/16b21f5c953dc66fcb001aa91a5e53f73d2d202f))
* drop duplicate group-roles recipes that broke the build ([#669](https://github.com/rafalpodles/board-planner/issues/669)) ([9a221f4](https://github.com/rafalpodles/board-planner/commit/9a221f4f5687ea3645fb4d9009844e29df1d683f))
* routes with no client address stop sharing one throttle bucket between every caller (BP-1030) ([#681](https://github.com/rafalpodles/board-planner/issues/681)) ([3f4bda6](https://github.com/rafalpodles/board-planner/commit/3f4bda6f82fffb5206b2df8b0df6ec67e82a4a89))
* shared controls say what they are to a screen reader, and the sprint form's dates fit a phone and match the row (BP-1033, BP-1028) ([#671](https://github.com/rafalpodles/board-planner/issues/671)) ([b5946bc](https://github.com/rafalpodles/board-planner/commit/b5946bcfafa320716a76103590add43f5efc0cf4))
* the Insights page header drops its Dashboard link (BP-1056) ([#698](https://github.com/rafalpodles/board-planner/issues/698)) ([9c40f17](https://github.com/rafalpodles/board-planner/commit/9c40f17b639fdc806d44e03d3752dc95f0f1ba38))
* the lease sweep leaves a task no run is holding (BP-1047) ([#684](https://github.com/rafalpodles/board-planner/issues/684)) ([b8df19f](https://github.com/rafalpodles/board-planner/commit/b8df19f61a18f17a535aeba82626dc628c364c3d))
* the sidebar's project list is re-read after a board is created, renamed or deleted (BP-1035) ([#666](https://github.com/rafalpodles/board-planner/issues/666)) ([883e0fd](https://github.com/rafalpodles/board-planner/commit/883e0fd43049bede5f172084df6a9a00255fde8e))
* the wizard's AI messages point to Settings → AI key and name who switched the key off (BP-1041) ([#690](https://github.com/rafalpodles/board-planner/issues/690)) ([e74d2a3](https://github.com/rafalpodles/board-planner/commit/e74d2a32314bdef34bf81a46ed8190eef841243d))
* the worker smoke runs on a production build and keeps its artifacts when it fails (BP-1050, BP-1049) ([#687](https://github.com/rafalpodles/board-planner/issues/687)) ([300b95e](https://github.com/rafalpodles/board-planner/commit/300b95e2acb629be3b85686fc91ba6010f8a52bc))

## [1.8.0](https://github.com/rafalpodles/board-planner/compare/v1.7.0...v1.8.0) (2026-10-11)


### Features

* a board maps identity provider groups to roles, applied at sign-in (BP-862) ([#664](https://github.com/rafalpodles/board-planner/issues/664)) ([3660cad](https://github.com/rafalpodles/board-planner/commit/3660cad8640a78b19ce45b46631e7bff6fbdd4b2))
* a grant records whether a person or a group mapping made it (BP-861) ([#660](https://github.com/rafalpodles/board-planner/issues/660)) ([080918f](https://github.com/rafalpodles/board-planner/commit/080918f0a5f21f1c08ec98262f7c7b644b068bd1))
* a person can download their data and delete their own account, and deletion erases what names them (BP-946) ([#663](https://github.com/rafalpodles/board-planner/issues/663)) ([3456984](https://github.com/rafalpodles/board-planner/commit/3456984d18712101b0663a0495c0b62d3576dda3))
* an organisation can require its single sign-on (BP-951) ([#653](https://github.com/rafalpodles/board-planner/issues/653)) ([826416c](https://github.com/rafalpodles/board-planner/commit/826416cbd57fdd4dbad02683b4912687193d8b54))
* an organisation sets an admin group for its own sign-in provider (BP-951) ([#659](https://github.com/rafalpodles/board-planner/issues/659)) ([bb30d85](https://github.com/rafalpodles/board-planner/commit/bb30d851f3acfa3948d37636464eb0bf3bad9ebe))
* an organisation switches Google and GitHub sign-in off for itself (BP-1027) ([#662](https://github.com/rafalpodles/board-planner/issues/662)) ([3b6fe95](https://github.com/rafalpodles/board-planner/commit/3b6fe95e287e7f2bc83e188a2403d1ce516bc242))
* an organisation's own sign-in provider, set up in Settings, on Pro and the trial (BP-951) ([#648](https://github.com/rafalpodles/board-planner/issues/648)) ([b08e65e](https://github.com/rafalpodles/board-planner/commit/b08e65e46c425e10332a1e2da16c1239525a70e8))
* Anthropic, Google and Mistral models run on the platform's AI key, each pinned to its own provider (BP-1026) ([#661](https://github.com/rafalpodles/board-planner/issues/661)) ([6fd73b7](https://github.com/rafalpodles/board-planner/commit/6fd73b712275637ba8067957ac2cdbdb79cfa68d))
* logging out on the hosted service goes to the sign-in at login.&lt;domain&gt; (BP-1023) ([#649](https://github.com/rafalpodles/board-planner/issues/649)) ([9a0954b](https://github.com/rafalpodles/board-planner/commit/9a0954b29cea681c69a7995f01f9f0450fcdcb4b))
* opening the sign-in host goes straight to the organisation you chose to remember (BP-1009) ([#636](https://github.com/rafalpodles/board-planner/issues/636)) ([8106adf](https://github.com/rafalpodles/board-planner/commit/8106adf55333b16dab103de01d736d5d23d17d24))
* the AI model is chosen beside the AI key from what the key in use runs, and checked when saved (BP-1024) ([#652](https://github.com/rafalpodles/board-planner/issues/652)) ([f73abaf](https://github.com/rafalpodles/board-planner/commit/f73abaf1c193db94c96acf507a8847bf22370df6))
* uploads per organisation follow the plan, 1 GB on Free and 20 GB on Pro, and Settings shows the usage (BP-967) ([#650](https://github.com/rafalpodles/board-planner/issues/650)) ([3fb789c](https://github.com/rafalpodles/board-planner/commit/3fb789c88eee32e20631dee260d83bb7f188c0aa))


### Bug Fixes

* drop the helper line under the e-mail field of the sign-in (BP-1008) ([#646](https://github.com/rafalpodles/board-planner/issues/646)) ([a7b378d](https://github.com/rafalpodles/board-planner/commit/a7b378d26f3e7f59f8d57df1e9ce59c2daaaf576))
* forgot and the setup code are no longer one bucket for every caller with no address, and a lockout of administrators is warned of where it happens (BP-847) ([#656](https://github.com/rafalpodles/board-planner/issues/656)) ([1a3612c](https://github.com/rafalpodles/board-planner/commit/1a3612ce40c0f8671e54e5e838a57c1ac4ea861b))
* isValidEmail refuses group-name prefixes and non-printable characters (BP-835) ([#651](https://github.com/rafalpodles/board-planner/issues/651)) ([7edc1a6](https://github.com/rafalpodles/board-planner/commit/7edc1a6f3fba68825784eaefb7c39b1d4ca76af9))
* REST write routes answer a body that is not JSON with 400, sprints are validated alike, a task names its parent, webhook payloads name board and task (BP-1019, BP-1021, BP-1020, BP-1018) ([#654](https://github.com/rafalpodles/board-planner/issues/654)) ([e0ede60](https://github.com/rafalpodles/board-planner/commit/e0ede60eddc55c1c3e812ca090879f6a6bca6f7c))
* the cloud's copy says admin and organisation, names the organisation at sign-in, and stops giving operator instructions to an organisation's admin (BP-922) ([#658](https://github.com/rafalpodles/board-planner/issues/658)) ([3b28154](https://github.com/rafalpodles/board-planner/commit/3b281545b8e05714879277ee115c90e67d43e0bf))
* the Origin fallback is per organisation, the wall checks inserts, invitations are budgeted per organisation and an export notices a delete (BP-923) ([#657](https://github.com/rafalpodles/board-planner/issues/657)) ([3275db0](https://github.com/rafalpodles/board-planner/commit/3275db029b015c69ead81ca97e4f135bbef948aa))
* the remember box on the sign-in says what it does, with the cookie in small print (BP-1022) ([#647](https://github.com/rafalpodles/board-planner/issues/647)) ([ab4dcba](https://github.com/rafalpodles/board-planner/commit/ab4dcba209b85f3954644a127894bca1f578637b))

## [1.7.0](https://github.com/rafalpodles/board-planner/compare/v1.6.0...v1.7.0) (2026-10-10)


### Features

* a board-planner agent skill as a Claude Code plugin, and its core rules in the MCP server's instructions (BP-998) ([#621](https://github.com/rafalpodles/board-planner/issues/621)) ([adc71f5](https://github.com/rafalpodles/board-planner/commit/adc71f5a220b46190c1468e80f1b4680735de338))
* a consumer order shows the pre-contract information, asks for the immediate-start consent, and can be withdrawn from in Settings (BP-941) ([#630](https://github.com/rafalpodles/board-planner/issues/630)) ([2541404](https://github.com/rafalpodles/board-planner/commit/2541404d2ef346c5eff4a9272ba55cc797b793b3))
* a Free cloud organisation connects one machine for workers and agents; trial and Pro any number (BP-989) ([#622](https://github.com/rafalpodles/board-planner/issues/622)) ([04a015c](https://github.com/rafalpodles/board-planner/commit/04a015ca7c15ee455320601cd13aa3c00cfb3263))
* a Free cloud organisation holds ten members, pending invitations included, and nobody loses access past it (BP-948) ([#593](https://github.com/rafalpodles/board-planner/issues/593)) ([0c0ddce](https://github.com/rafalpodles/board-planner/commit/0c0ddce149fea874f1f53bf98a5bf3dd64d40edf))
* a Pro organisation's people are told to the licence service when they change, and the panel shows the members and the next invoice (BP-949) ([#600](https://github.com/rafalpodles/board-planner/issues/600)) ([3265c75](https://github.com/rafalpodles/board-planner/commit/3265c753a4fe94383367886dc94a75dc5e3801ca))
* a subscription's key says whether it renews or was cancelled: no countdown for a renewing one, Pro ends with the period when cancelled, the 14 days only for a failed payment (BP-975, BP-977, BP-983) ([#604](https://github.com/rafalpodles/board-planner/issues/604)) ([78fed67](https://github.com/rafalpodles/board-planner/commit/78fed67849ae9ed51f750dfb35e6348b7eddc1a0))
* a trial ends on its day with no 14-day grace, marked by a signed trial field (BP-950) ([#592](https://github.com/rafalpodles/board-planner/issues/592)) ([e4b0947](https://github.com/rafalpodles/board-planner/commit/e4b09479dfed87e5588336c2bdbba0dec422d76f))
* add interactive MCP Apps views (BP-969) ([#595](https://github.com/rafalpodles/board-planner/issues/595)) ([07c7321](https://github.com/rafalpodles/board-planner/commit/07c7321b32a6a13169b9f69a0b27da446ac20296))
* AI requests go only to providers that do not train on them, the PM agent defaults to an OpenAI model, and monthly backups are kept 90 days ([#619](https://github.com/rafalpodles/board-planner/issues/619)) ([86ceabf](https://github.com/rafalpodles/board-planner/commit/86ceabfaf378353cd81012a1710c0d4dae6c5ea4))
* an inactive Free organisation gets 30 days' notice, a link to its export and a reminder before it is deleted (BP-999) ([#626](https://github.com/rafalpodles/board-planner/issues/626)) ([31d313e](https://github.com/rafalpodles/board-planner/commit/31d313e944f70a0821f86c8b00de8482af6cc522))
* an interactive restore rehearsal for the backups (BP-965) ([#607](https://github.com/rafalpodles/board-planner/issues/607)) ([3193b04](https://github.com/rafalpodles/board-planner/commit/3193b048c46e5bb147f1e223f00d6d21520cf044))
* an invitation is deleted 90 days after it is accepted, revoked or expired (BP-947) ([#629](https://github.com/rafalpodles/board-planner/issues/629)) ([f8f6fb5](https://github.com/rafalpodles/board-planner/commit/f8f6fb588927cfd0ccf26aeaa57adabb212e2a1b))
* an organisation with no plan and no use is told, then suspended and deleted (BP-674) ([#597](https://github.com/rafalpodles/board-planner/issues/597)) ([fab7ceb](https://github.com/rafalpodles/board-planner/commit/fab7cebfdca3ac5b5feff28711f15eabdc72d165))
* board swimlanes by assignee, priority or category, with drops that set the row's value in one request (BP-885) ([#618](https://github.com/rafalpodles/board-planner/issues/618)) ([457f500](https://github.com/rafalpodles/board-planner/commit/457f50026ec3bd7f1568e52d6336368fcc9a8878))
* cloud sign-up and invitations require accepting the Terms and record the version (BP-939) ([#624](https://github.com/rafalpodles/board-planner/issues/624)) ([7facb6b](https://github.com/rafalpodles/board-planner/commit/7facb6ba78aa36d13ce739527a40553897c68d19))
* every model call goes through one gateway that counts tokens per organisation, and refuses with the number and the renewal (BP-679, BP-680) ([#608](https://github.com/rafalpodles/board-planner/issues/608)) ([af18701](https://github.com/rafalpodles/board-planner/commit/af18701eec8b7e699c88a64f04ae3e00885a15f2))
* group the list view by assignee, priority, category, status or a dropdown field (BP-884) ([#611](https://github.com/rafalpodles/board-planner/issues/611)) ([bd33c6e](https://github.com/rafalpodles/board-planner/commit/bd33c6ef0c571e401b6859844aec9a38e522bb8b))
* hourly encrypted MongoDB backups to Cloudflare R2 with a tested restore (BP-965) ([#605](https://github.com/rafalpodles/board-planner/issues/605)) ([aacc793](https://github.com/rafalpodles/board-planner/commit/aacc79376487adc22b6752955f8efdbf6a18628f))
* in the cloud, Settings shows the subscription and starts checkout or the portal through the licence service (BP-676) ([#598](https://github.com/rafalpodles/board-planner/issues/598)) ([193b869](https://github.com/rafalpodles/board-planner/commit/193b869b218d6c3fe43339f0d0246069dffddd75))
* labels get a multi-pick filter with any/all, are found by search and edited in the list (BP-887) ([#613](https://github.com/rafalpodles/board-planner/issues/613)) ([40924d8](https://github.com/rafalpodles/board-planner/commit/40924d8520388a889899fdaae3a3a9a2d0afc90b))
* mark what the PM agent writes as AI-generated (BP-1000) ([#634](https://github.com/rafalpodles/board-planner/issues/634)) ([0da0865](https://github.com/rafalpodles/board-planner/commit/0da0865d6c2f2cac24ea086a0eb20f17a284213c))
* one OpenRouter key for the PM agent and AI Assist, an organisation's own first, ours only on a plan that includes it (BP-652) ([#589](https://github.com/rafalpodles/board-planner/issues/589)) ([f66bcc7](https://github.com/rafalpodles/board-planner/commit/f66bcc7278414abb0e980e5b72874961f8cb29ca))
* organisation sign-up is limited by the mailbox, not its spelling, and by the company domain (BP-674) ([#596](https://github.com/rafalpodles/board-planner/issues/596)) ([c22ec5b](https://github.com/rafalpodles/board-planner/commit/c22ec5bbdd87516e04790d1372f24ba967e8ad45))
* refuse an organisation name already in use or reserved (BP-1010) ([#637](https://github.com/rafalpodles/board-planner/issues/637)) ([7649ebc](https://github.com/rafalpodles/board-planner/commit/7649ebcaac57d22486f44fe335a170bc5a33a98f))
* saved views, personal or shared, opened from a link, with Me in the assignee filter (BP-886) ([#615](https://github.com/rafalpodles/board-planner/issues/615)) ([918ccb5](https://github.com/rafalpodles/board-planner/commit/918ccb5ce59ef061c98d88d8d8d0fb48f158ae5d))
* Settings → AI key shows the month's PM turns and model calls beside the tokens (BP-647) ([#617](https://github.com/rafalpodles/board-planner/issues/617)) ([eb775be](https://github.com/rafalpodles/board-planner/commit/eb775be6ee525b3d5bcbca7d613abceaddda53a5))
* Settings shows what AI has used and when it renews, and the operator can switch its key off for one organisation (BP-680) ([#614](https://github.com/rafalpodles/board-planner/issues/614)) ([76a10bc](https://github.com/rafalpodles/board-planner/commit/76a10bc9f08b120f4495e586ddea464c1bb3bf88))
* the app keeps crawlers off its API, names its sign-in page and ships favicon.ico and an apple-touch-icon (BP-990) ([#616](https://github.com/rafalpodles/board-planner/issues/616)) ([edb464b](https://github.com/rafalpodles/board-planner/commit/edb464b9df11c5ca41d888f2af103d99067b9ee6))
* the operator sets an organisation's AI token allowance, and the platform list reports usage against it (BP-678) ([#610](https://github.com/rafalpodles/board-planner/issues/610)) ([0d2a5f3](https://github.com/rafalpodles/board-planner/commit/0d2a5f376d0d6f08523cb9aa9e4184ec83d1a1d5))
* the platform's AI key runs only allowed models; any model stays open with the organisation's own key (BP-1001) ([#628](https://github.com/rafalpodles/board-planner/issues/628)) ([6d47db9](https://github.com/rafalpodles/board-planner/commit/6d47db9946492442d80f4a91473660f143c9f6d7))
* the platform's organisation list reports each organisation's usage against its limits (BP-678) ([#609](https://github.com/rafalpodles/board-planner/issues/609)) ([9eca5d9](https://github.com/rafalpodles/board-planner/commit/9eca5d9cf3631a1c72ed259b4f6fad496449c85d))
* the PM agent's answers, comments, tasks and notifications, and AI Assist, say they come from an AI (BP-942) ([#623](https://github.com/rafalpodles/board-planner/issues/623)) ([245814d](https://github.com/rafalpodles/board-planner/commit/245814d06cd3f1eb3749399a86b33c779566975a))
* the PM turn and token caps and the generation cap are gone, and a project's day is read from the gateway's usage rows (BP-681, BP-682) ([#612](https://github.com/rafalpodles/board-planner/issues/612)) ([b242233](https://github.com/rafalpodles/board-planner/commit/b242233b3b6148ccfe8efbe1bf38941014cdc095))
* the sidebar shows the organisation's plan and when it ends, with Upgrade on Free and Renew near the end (BP-930) ([#586](https://github.com/rafalpodles/board-planner/issues/586)) ([b786bc7](https://github.com/rafalpodles/board-planner/commit/b786bc7186f79a641a98dcd7a417c6d923069150))
* the Subscription panel says what is bought: the price of each period, the members included and what one above them costs (BP-980) ([#602](https://github.com/rafalpodles/board-planner/issues/602)) ([7051509](https://github.com/rafalpodles/board-planner/commit/70515094fa8494e4c755b3b36745c3717ce6f1e5))


### Bug Fixes

* a new organisation pulls its licence at once at sign-up instead of waiting for the daily pull (BP-929) ([#585](https://github.com/rafalpodles/board-planner/issues/585)) ([0773ed1](https://github.com/rafalpodles/board-planner/commit/0773ed1cb516a43ffd31fd756b1733c084a89a98))
* bp_last_organisation is a session cookie, so every cookie stays strictly necessary (BP-1002) ([#627](https://github.com/rafalpodles/board-planner/issues/627)) ([a31fe89](https://github.com/rafalpodles/board-planner/commit/a31fe8922ab53f24bbcfc391c63723e070a54d6f))
* clear the two high advisories, and read a refused upload before its 413 so CI is green on Node 26.11 (BP-953, BP-954) ([#590](https://github.com/rafalpodles/board-planner/issues/590)) ([3c08ef9](https://github.com/rafalpodles/board-planner/commit/3c08ef9681feab7c156fe6a6f31eabb71d9c3517))
* the subscription panel no longer prints the seller's name and address ([#639](https://github.com/rafalpodles/board-planner/issues/639)) ([1d36d76](https://github.com/rafalpodles/board-planner/commit/1d36d76066be74c7c1b0dda1fe82b1e71a2dd6c6))
* the worker's example board address is an organisation host, not the default organisation's (BP-1005) ([#631](https://github.com/rafalpodles/board-planner/issues/631)) ([d92cdb3](https://github.com/rafalpodles/board-planner/commit/d92cdb33f4a9b77f71f7e472bb260161fec4b314))
* two e2e flakes, the organisation first-read race and dark-theme contrast on accent tints (BP-993, BP-994, BP-995, BP-997) ([#625](https://github.com/rafalpodles/board-planner/issues/625)) ([ec13557](https://github.com/rafalpodles/board-planner/commit/ec135574264d7ee21211581b76d0d93cda3120b2))

## [1.6.0](https://github.com/rafalpodles/board-planner/compare/v1.5.0...v1.6.0) (2026-10-06)


### Features

* a Confirm this address button on Profile proves the address an account already has (BP-928) ([#584](https://github.com/rafalpodles/board-planner/issues/584)) ([d636af2](https://github.com/rafalpodles/board-planner/commit/d636af25b430dc578debca1611104bd615a94ec2))
* a proven address creates an organisation on its own subdomain from the platform host, as its first administrator (BP-673) ([#582](https://github.com/rafalpodles/board-planner/issues/582)) ([adc9179](https://github.com/rafalpodles/board-planner/commit/adc9179e28348cbfa359c1c55a67af1bfdcbd5c6))
* each hosted organisation pulls its licence from the licence service daily, through the push's own checks (BP-897) ([#581](https://github.com/rafalpodles/board-planner/issues/581)) ([39858c4](https://github.com/rafalpodles/board-planner/commit/39858c43e6d08b9ff7e462d619b3f3c2f9365ff2))
* MCP adds board setup, archive and owner-only delete, epic progress and a repository sync (BP-914 to BP-917) ([#575](https://github.com/rafalpodles/board-planner/issues/575)) ([f5d1429](https://github.com/rafalpodles/board-planner/commit/f5d14290adf9e6d4f0d74b6182e8bf778ca9fa77))
* sign in on the platform host by e-mail first, then the organisation's password, handed to its own host by a single-use code (BP-919) ([#578](https://github.com/rafalpodles/board-planner/issues/578)) ([4e368e1](https://github.com/rafalpodles/board-planner/commit/4e368e195d90a48eca96b9f2d020240491404d3e))
* the app names its organisation in the sidebar and on Settings → Organisation, where an admin renames it (BP-920) ([#577](https://github.com/rafalpodles/board-planner/issues/577)) ([930e687](https://github.com/rafalpodles/board-planner/commit/930e6874a6a943e577a09ac2eef879a288de4721))


### Bug Fixes

* **deps:** proxy-addr 2.0.8 and source-map-js 1.2.2 for two advisories published today (BP-925) ([#580](https://github.com/rafalpodles/board-planner/issues/580)) ([0c5628c](https://github.com/rafalpodles/board-planner/commit/0c5628c32dce60f45d878a5684c8d95737238430))
* public pages on an address with no organisation or a suspended one, refused uploads, the banners' layout and the export, from the Phase 2 UI review (BP-921) ([#583](https://github.com/rafalpodles/board-planner/issues/583)) ([341bfb8](https://github.com/rafalpodles/board-planner/commit/341bfb8ceb595c7173ef3b005cdc0360746131e2))

## [1.5.0](https://github.com/rafalpodles/board-planner/compare/v1.4.0...v1.5.0) (2026-10-05)


### Features

* a Mongoose wall refuses any query on an organisation's data that does not name it (BP-890) ([#556](https://github.com/rafalpodles/board-planner/issues/556)) ([04b4828](https://github.com/rafalpodles/board-planner/commit/04b48282fff0cea0f24a232d934713f07b951fb2))
* a person and every credential belong to one tenant; the global uniques go (BP-665) ([#550](https://github.com/rafalpodles/board-planner/issues/550)) ([52e5b53](https://github.com/rafalpodles/board-planner/commit/52e5b5381dbddd654565a766a63093b3fc4355a3))
* admins can copy a pending invitation's link instead of resending the email (BP-902) ([#564](https://github.com/rafalpodles/board-planner/issues/564)) ([785a14c](https://github.com/rafalpodles/board-planner/commit/785a14c504656a547c97ed9bbe105f8424d630d0))
* an organisation can be suspended, exported and deleted, by the operator and its own admin (BP-893) ([#573](https://github.com/rafalpodles/board-planner/issues/573)) ([e618b94](https://github.com/rafalpodles/board-planner/commit/e618b94e676daefcd271cb086b4f22bf285a80d3))
* Coda becomes the first Pro connector, in src/ee behind integrations.coda (BP-651) ([#540](https://github.com/rafalpodles/board-planner/issues/540)) ([0b97bc3](https://github.com/rafalpodles/board-planner/commit/0b97bc34e1e85d5e78bd4a1d60aa6252998c3fc3))
* db-scope.ts, a tenant-confined model accessor, and a ratchet on raw model access (BP-663) ([#544](https://github.com/rafalpodles/board-planner/issues/544)) ([96f0f01](https://github.com/rafalpodles/board-planner/commit/96f0f0115ea13a8b41704632ac5cfae8c00eb35b))
* each organisation carries its own licence, stored by the licence service through a signed request (BP-891) ([#555](https://github.com/rafalpodles/board-planner/issues/555)) ([63c58ee](https://github.com/rafalpodles/board-planner/commit/63c58ee7f0c1f8c4cb62808e0890188ecb47f33f))
* each organisation's secrets are sealed under its own data key (BP-898) ([#562](https://github.com/rafalpodles/board-planner/issues/562)) ([23398ea](https://github.com/rafalpodles/board-planner/commit/23398eaa8ebf716c18af9037057d2619b3bc0882))
* each project signs its webhook deliveries with its own key, and can rotate it (BP-669) ([#561](https://github.com/rafalpodles/board-planner/issues/561)) ([1a43087](https://github.com/rafalpodles/board-planner/commit/1a43087563d08ce1ab4f6562cde02cb7fc31f168))
* every log line names its organisation, and one organisation cannot eat another's share of the instance (BP-894) ([#563](https://github.com/rafalpodles/board-planner/issues/563)) ([69aa4eb](https://github.com/rafalpodles/board-planner/commit/69aa4ebe40c482b3c24abff27d1ffb95a6298022))
* every model carries a tenant, and a one-off script puts one there (BP-662) ([#542](https://github.com/rafalpodles/board-planner/issues/542)) ([6761f0e](https://github.com/rafalpodles/board-planner/commit/6761f0ebf8162523d6cbbcf564cb5975c5cd1395))
* grants refuse a project outside the caller's tenant first (BP-664) ([#548](https://github.com/rafalpodles/board-planner/issues/548)) ([75b108b](https://github.com/rafalpodles/board-planner/commit/75b108bac68f36750c347c99df8eae80f4f69963))
* MCP parity — answers, paging and filters, task fields, checklists, batches, people, sprints, comments, reporting (BP-905 to BP-913) ([#572](https://github.com/rafalpodles/board-planner/issues/572)) ([ee401e0](https://github.com/rafalpodles/board-planner/commit/ee401e09b5763864af6a40fa031fc28e9ec7fb3e))
* production keeps app.board-planner.com as the default organisation's host when organisations move to subdomains (BP-671) ([#576](https://github.com/rafalpodles/board-planner/issues/576)) ([130725d](https://github.com/rafalpodles/board-planner/commit/130725d4a7e35d9b85fa6094e7836d0d245619be))
* remove the stdio MCP server, /api/mcp is the one transport (BP-291) ([#567](https://github.com/rafalpodles/board-planner/issues/567)) ([73546e2](https://github.com/rafalpodles/board-planner/commit/73546e229950e904299cec12e92ca52450c351a1))
* settings per tenant, and schedulers run for every tenant in its own clock (BP-667) ([#551](https://github.com/rafalpodles/board-planner/issues/551)) ([760e370](https://github.com/rafalpodles/board-planner/commit/760e370a42e6d74ba7e591ba0ff62925a961a536))
* **shell:** the collapsed sidebar lists projects and sections, and can expand on hover (BP-918) ([#574](https://github.com/rafalpodles/board-planner/issues/574)) ([868dae3](https://github.com/rafalpodles/board-planner/commit/868dae3e1db16fa3b39b43fda317559ac14fe088))
* tenant is required and immutable, with no default (BP-663) ([#547](https://github.com/rafalpodles/board-planner/issues/547)) ([851816d](https://github.com/rafalpodles/board-planner/commit/851816dac2fb415cf9a603284e220cc6a78a3985))
* the first account names the instance's organisation (BP-888) ([#543](https://github.com/rafalpodles/board-planner/issues/543)) ([cb88809](https://github.com/rafalpodles/board-planner/commit/cb88809cd64eaa7b66d746d0d43ebc0d1d5a0513))
* the host names the tenant and every address is the tenant's own, behind TENANT_DOMAIN (BP-666) ([#549](https://github.com/rafalpodles/board-planner/issues/549)) ([6c3c419](https://github.com/rafalpodles/board-planner/commit/6c3c4192613907f5cdde892787f53f797b06451a))
* the OIDC relay finds a sign-in in any organisation and sends it home there (BP-895) ([#559](https://github.com/rafalpodles/board-planner/issues/559)) ([c0f72ad](https://github.com/rafalpodles/board-planner/commit/c0f72ad09855b973daf7ea8d6029474878246ab4))
* the platform operator is the licence service, with a platform log, and an organisation's admin sees nothing instance-wide (BP-892) ([#566](https://github.com/rafalpodles/board-planner/issues/566)) ([4d61325](https://github.com/rafalpodles/board-planner/commit/4d613251ec795b1e175ca7c588ff61899ba9a1b8))
* uploaded files carry their organisation, and every read of GridFS names it (BP-668) ([#558](https://github.com/rafalpodles/board-planner/issues/558)) ([682473d](https://github.com/rafalpodles/board-planner/commit/682473d6db8953009a35092afdf193bd9a907663))


### Bug Fixes

* MCP resolves a task key with one read and accepts every valid project key (BP-904) ([#568](https://github.com/rafalpodles/board-planner/issues/568)) ([38203ca](https://github.com/rafalpodles/board-planner/commit/38203caa004d6f8b76742d765d16e1e224549605))

## [1.4.0](https://github.com/rafalpodles/board-planner/compare/v1.3.0...v1.4.0) (2026-10-03)


### Features

* an OIDC relay, one return address for every sign-in provider (BP-851) ([#539](https://github.com/rafalpodles/board-planner/issues/539)) ([853139a](https://github.com/rafalpodles/board-planner/commit/853139a32db2c2c2e32f42200efa1b56b6b81975))
* deactivate an account instead of deleting it (BP-832) ([#528](https://github.com/rafalpodles/board-planner/issues/528)) ([850ef11](https://github.com/rafalpodles/board-planner/commit/850ef11d79b01ce09270aa9ee11f8d452a0b3385))
* GitHub as a sign-in provider over OAuth 2, its person read from the API (BP-829) ([9c8f3b4](https://github.com/rafalpodles/board-planner/commit/9c8f3b43187674283ef1ef08d2af5117a1e0dfc1))
* OIDC sign-in and acceptance — provider config, the round trip, identities, password-less accounts (BP-828) ([f78bc88](https://github.com/rafalpodles/board-planner/commit/f78bc8866e5219d860ef45f12fcad57c86feecff))
* PASSWORD_SIGN_IN=off — sign in with providers only (BP-830) ([#527](https://github.com/rafalpodles/board-planner/issues/527)) ([dca3fb9](https://github.com/rafalpodles/board-planner/commit/dca3fb9c5eca7fd9b6ca9e35dc48c5477df3271a))
* PASSWORD_SIGN_IN=off refuses every password endpoint and needs a provider at startup (BP-830) ([c1c87ff](https://github.com/rafalpodles/board-planner/commit/c1c87ff81e44ce9756cf66dca59ea7325d689e38))
* provider buttons on sign-in and invitation, SSO acceptance page, linked providers in Settings → Security (BP-828) ([0c60da9](https://github.com/rafalpodles/board-planner/commit/0c60da9d40658dc53b520426366746e8d2b02cc6))
* record the last sign-in and list each account's sign-in methods (BP-831) ([bb98633](https://github.com/rafalpodles/board-planner/commit/bb98633f1b034e3057396aae24319c0608077b68))
* self-service sign-up for allowed domains, and an OIDC group that decides admins (BP-833) ([#530](https://github.com/rafalpodles/board-planner/issues/530)) ([461a6b0](https://github.com/rafalpodles/board-planner/commit/461a6b03779174e7aedc2c819512e2aaa421a487))
* set up the first account with a sign-in provider; a provider sign-in returns to next (BP-830) ([1d253ca](https://github.com/rafalpodles/board-planner/commit/1d253caef6aa9e7650b0b87ec07394f33992fad2))
* sign in with GitHub (BP-829) ([#526](https://github.com/rafalpodles/board-planner/issues/526)) ([aea364d](https://github.com/rafalpodles/board-planner/commit/aea364d7818f428155d2deed2af31d2413fb52be))
* sign in with OIDC and Google alongside the password (BP-828) ([#524](https://github.com/rafalpodles/board-planner/issues/524)) ([a151784](https://github.com/rafalpodles/board-planner/commit/a1517843d15ca20d5c5d977b33504d245f4c0949))
* Users screen shows status, last activity and sign-in methods (BP-831) ([#529](https://github.com/rafalpodles/board-planner/issues/529)) ([d9a93f1](https://github.com/rafalpodles/board-planner/commit/d9a93f1d03e4004c9323ce5cc33eb051b11900d7))
* Users screen shows status, last sign-in and sign-in methods, and filters by status (BP-831) ([4a58612](https://github.com/rafalpodles/board-planner/commit/4a58612b6ee9440e3b7ca0c9421a87bd1666f511))
* with password sign-in off the pages offer providers only; a password is no way in (BP-830) ([45602c4](https://github.com/rafalpodles/board-planner/commit/45602c40c20c264422042dadc41432cb7e4b8c25))


### Bug Fixes

* a deactivated account is given no board, whatever a client sends (BP-832) ([a791f89](https://github.com/rafalpodles/board-planner/commit/a791f895808bcc7c8c905f2d5309270ffc2596ee))
* a deactivated co-owner can be taken off a board or deleted; co-owners deactivated at once leave one (BP-832) ([df7f0fd](https://github.com/rafalpodles/board-planner/commit/df7f0fd2a2b3fc534e87bfa46d7f3859d8a13781))
* a deactivated inviter grants nothing; mutual deactivation leaves an admin; both worker entries refuse; reactivation revokes leftovers (BP-832) ([ec49095](https://github.com/rafalpodles/board-planner/commit/ec49095df4f4093be21c0e63bfca7391812ced04))
* a demotion undone when its request fails, the delete's mark undone only if still its own, owner restores that cannot no-op, role refusals in a toast (BP-841) ([293096a](https://github.com/rafalpodles/board-planner/commit/293096a0e6ca13bdafffb4a4ee7829c62de73b04))
* a failed round trip returns where it began, an invitee is routed into their invitation, owners leave others' lapsed invitations, a claim is released on failure, a resend drops unbacked boards (BP-843) ([f4bcdd8](https://github.com/rafalpodles/board-planner/commit/f4bcdd8806011b8e10535ba2c96a81702f94941e))
* a former issuer's links count as no way in, a reset proves only the address it reached, a link cannot outlive its session, and linked has a message (BP-842) ([b1965e3](https://github.com/rafalpodles/board-planner/commit/b1965e30e1be02d19f3bab37b5762dfec9ff38f8))
* a GitHub acceptance proves no address; the sign-in API never another GitHub's; derived site must be https; clearer refusals (BP-829) ([4fc816f](https://github.com/rafalpodles/board-planner/commit/4fc816fdc1417dab9f22ad1f9e4a84ffced8827d))
* a lapsed invitation names who can clear it and how, and a resend names only the boards it actually removed (BP-843) ([d577544](https://github.com/rafalpodles/board-planner/commit/d577544c34dbd28f2432a35e69c73113fcdcc286))
* a newcomer with a pending invitation accepts it instead of signing up; the domain control says when the group applies (BP-833) ([3ce8b3e](https://github.com/rafalpodles/board-planner/commit/3ce8b3ea47c17bee9f76feffe05afba3b15dedb0))
* a passwords-off lockout is a startup warning, not an exit; Google proves Gmail only; invitation use unthrottled with no address (BP-840) ([3937ccd](https://github.com/rafalpodles/board-planner/commit/3937ccd8c7c0d2c2306c3e05fc0f2f346f8279ed))
* a resend keeps a board whose adder was deleted, as BP-826 decided, and drops only one whose adder lost the standing (BP-843) ([aad3ea7](https://github.com/rafalpodles/board-planner/commit/aad3ea738c1d0475df0428f757ecfd578b646823))
* a reset mailed to a moved address is refused, its proof cannot undo the password, issuers matched canonically, unlinking always asks for a recent sign-in without a password (BP-842) ([0bed3ea](https://github.com/rafalpodles/board-planner/commit/0bed3eab75aa985e612d0bd2c8e06885bd82743a))
* a retried acceptance record keeps its own claim, a lapsed invitation says so, a resend names the boards it left out (BP-843) ([b0ba234](https://github.com/rafalpodles/board-planner/commit/b0ba234213fc54740aa928fa5b9c92496c921511))
* accepting an invitation reads the link before hashing, so an unthrottled caller with a made-up one costs a read (BP-840) ([8e936cc](https://github.com/rafalpodles/board-planner/commit/8e936cc8497d071214548788b44c2c9d6a7c5ed5))
* admins confirm an address and sign somebody out everywhere; pages draw passwords on until told; off-mode copy (BP-830) ([f967e4c](https://github.com/rafalpodles/board-planner/commit/f967e4c86f6fd7f10dbe900f7c7115d10cdb4b50))
* an account action comes alone; signing out says GitHub alone cannot bring them back (BP-830) ([69bfa59](https://github.com/rafalpodles/board-planner/commit/69bfa590e8d965d7e727410432ee567e9d5bea6b))
* both account actions in one request are refused, not half done (BP-830) ([eadd8ce](https://github.com/rafalpodles/board-planner/commit/eadd8ce7dd1ffed11fc0aa1a470703ad0d58adb1))
* Confirm address says what it opens before it is done (BP-830) ([1b11f35](https://github.com/rafalpodles/board-planner/commit/1b11f35f10a303475a89cf6fc5043f1023f75605))
* deactivated admins and owners stop counting; no sole owner deactivated; recurrence skips them; members marked; no sign-out of a deactivated account (BP-832) ([26cf46c](https://github.com/rafalpodles/board-planner/commit/26cf46cd8f673dcdd9d67ed0af756338c2db4d74))
* demote, delete and board member changes count the last admin and owner again after writing (BP-841) ([b088df7](https://github.com/rafalpodles/board-planner/commit/b088df7b29436740081c57c4a3fa02d114ba95e1))
* domains saved before the provider went can still be cleared (BP-833) ([a656d00](https://github.com/rafalpodles/board-planner/commit/a656d00ced4222fdbf13c039e355d1e36df0242b))
* GitHub never links by address at sign-in; invitations match any verified GitHub address; sign-in API from the site; GITHUB_OAUTH_BASE_URL must be https (BP-829) ([26dc26b](https://github.com/rafalpodles/board-planner/commit/26dc26b50e2b065674badcd189e1a1d7031bc65b))
* GITHUB_OAUTH_BASE_URL must be a bare origin; pin strict verified; stub answers /user before logging (BP-829) ([b6e3ae5](https://github.com/rafalpodles/board-planner/commit/b6e3ae5150ff5058c4fd8fa240a15d66c801d9ed))
* googlemail counts as Google's own; the password-less page says a reset unlinks providers; tests pin the admin's unproven address, the password-less 409, the shared acceptance and the machine-credential link refusal (BP-828) ([032cc65](https://github.com/rafalpodles/board-planner/commit/032cc65e719ce232142e236325dd068fc8452763))
* head the provider link block and label its password field (BP-828) ([be96b45](https://github.com/rafalpodles/board-planner/commit/be96b458da11d7b3ea078445f1f98d3c2f224c91))
* identity links — a former issuer's links count as no way in, resets prove only the address they reached, a link cannot outlive its session (BP-842) ([#532](https://github.com/rafalpodles/board-planner/issues/532)) ([da2f490](https://github.com/rafalpodles/board-planner/commit/da2f4902f8650dc764cb57eca6064c95d6f08dcf))
* invitation flows — failed round trips return where they began, invitees reach their invitation, lapsed invitations stay with their sender (BP-843) ([#534](https://github.com/rafalpodles/board-planner/issues/534)) ([0666124](https://github.com/rafalpodles/board-planner/commit/066612420f418a079db461394d2058d3acd62c16))
* linking a provider asks for the password, and every password change unlinks providers (BP-828) ([e19aaf7](https://github.com/rafalpodles/board-planner/commit/e19aaf7648db2bcac15df40bd3de20656fba7752))
* name the domains button Save domains, apart from the edit dialog's Save (BP-833) ([e0a612b](https://github.com/rafalpodles/board-planner/commit/e0a612b966eda6875e2675aa57f4d32e74500377))
* no password set on a deactivated account (BP-832) ([b70f7b5](https://github.com/rafalpodles/board-planner/commit/b70f7b5b5550768ff69aa727785281f34ec4b463))
* no sign-out of a deactivated account through the API either (BP-832) ([455b204](https://github.com/rafalpodles/board-planner/commit/455b2045f021efc2224aa097eb79ad8a48526d51))
* OIDC links only to a proven address, keys identities by issuer, and closes the review's races (BP-828) ([db43296](https://github.com/rafalpodles/board-planner/commit/db432960c8731ecf12d8f72bbc1dbd8c184c33a2))
* provider-first copy order, no password promised on a mismatch with passwords off, no password form from a failed read with them off, the unsaved hint announced (BP-844) ([25ee52c](https://github.com/rafalpodles/board-planner/commit/25ee52ca2a57cd4ed31eda62170e0ded1449b993))
* read the sign-in line as 'Last signed in' so a dated entry reads too (BP-831) ([2bfeb21](https://github.com/rafalpodles/board-planner/commit/2bfeb2147588fca60afed4bd7a8b691ff3d2e9c6))
* say the admin group applies at sign-in, warn on a missing groups claim and on public mail domains (BP-833) ([1e5bec9](https://github.com/rafalpodles/board-planner/commit/1e5bec92338e941f9e15f230a01d5bd71d248280))
* sign-in availability — no shared SSO throttle, a passwords-off lockout warning, MCP consent through a provider (BP-840) ([#536](https://github.com/rafalpodles/board-planner/issues/536)) ([484e1f9](https://github.com/rafalpodles/board-planner/commit/484e1f97683ed11f592b6aeb3cdc03231117b543))
* SSO throttles no longer one bucket for everybody, passwords off refuses to lock admins out, MCP consent offers a provider (BP-840) ([441c453](https://github.com/rafalpodles/board-planner/commit/441c453dbd51d2cc2b11ddf136a6e4922e1b0465))
* the GitHub-off warning logs an origin, never the raw value; the only-this-site tests assert every call (BP-829) ([bf22433](https://github.com/rafalpodles/board-planner/commit/bf2243363bd7fed38de1f308ab440e2f5d973d32))
* the last admin and last board owner hold against concurrent demote, delete and member removal (BP-841) ([#533](https://github.com/rafalpodles/board-planner/issues/533)) ([8f8d94d](https://github.com/rafalpodles/board-planner/commit/8f8d94d457f0df0a9da735013d9021ee281ef272))
* the link password field's label no longer reads as the change form's current password (BP-828) ([a6d7c1f](https://github.com/rafalpodles/board-planner/commit/a6d7c1f9b1aef996c1534bdcc1aac15d17bcdd05))
* the lockout check counts only links a provider still signs in through (BP-840) ([9f74306](https://github.com/rafalpodles/board-planner/commit/9f743069798fd2c9fac80f6b93931bf19d21843a))
* the save no longer rewrites a role already written, and an owner put back by a restore is recorded (BP-841) ([dfbccd8](https://github.com/rafalpodles/board-planner/commit/dfbccd88a05b2145c45a4b247ddac6ff761a88f8))
* the security page refreshes providers after a password change and says it unlinks them; pin link lockout, race fallback and unlink audits (BP-828) ([c04b338](https://github.com/rafalpodles/board-planner/commit/c04b33853eb08a752d1d9de7ec4a0d36dbf20441))
* Users screen dates activity by live sessions, drops unconfigured providers, labels lapsed invitations Expired (BP-831) ([da21833](https://github.com/rafalpodles/board-planner/commit/da218333efe69af90b358040b764816bea4dbf3c))
* Users, Security and Profile copy and state for providers and passwords; invitation copy follows the password switch (BP-844) ([59a0b70](https://github.com/rafalpodles/board-planner/commit/59a0b70a45e4242f7ddb99004f79b8e56a3a2a31))
* Users, Security and Profile say what is true about passwords and providers (BP-844) ([#535](https://github.com/rafalpodles/board-planner/issues/535)) ([86b1254](https://github.com/rafalpodles/board-planner/commit/86b12542d4b3303adfe40545479f0ec49c75e56d))
* warn about a public mail domain as it is typed, from a longer list (BP-833) ([1f80260](https://github.com/rafalpodles/board-planner/commit/1f80260de02b4f33800dfcad0864d39ff813810a))
* with no password to ask, linking or unlinking a provider needs a sign-in made minutes ago (BP-830) ([b6b14da](https://github.com/rafalpodles/board-planner/commit/b6b14da5be75c65ee574d4873003630e7e5e2c9a))

## [1.3.0](https://github.com/rafalpodles/board-planner/compare/v1.2.1...v1.3.0) (2026-10-02)


### Features

* board owners invite people by e-mail to their own boards (BP-827) ([366aa38](https://github.com/rafalpodles/board-planner/commit/366aa38dd603dec9d9235bdf4d344a7dd9c5752d))
* board owners invite people by e-mail to their own boards (BP-827) ([c297117](https://github.com/rafalpodles/board-planner/commit/c29711709cdee11d390167beff6b4d787cf3a31d))
* board owners invite people by e-mail to their own boards (BP-827) ([#523](https://github.com/rafalpodles/board-planner/issues/523)) ([366aa38](https://github.com/rafalpodles/board-planner/commit/366aa38dd603dec9d9235bdf4d344a7dd9c5752d))
* invitation model and API — invite, resend, revoke, look up, accept (BP-826) ([f2c9263](https://github.com/rafalpodles/board-planner/commit/f2c9263374a11b504a176e28b029757ec24e9a7b))
* invite dialog, pending invitations and the accept page (BP-826) ([46c0fcd](https://github.com/rafalpodles/board-planner/commit/46c0fcdbe123695cc1cd50f55dc1958ca1d101ee))
* invite people by e-mail; the invitee makes their own account (BP-826) ([243e263](https://github.com/rafalpodles/board-planner/commit/243e263700b1628ee93d11a4541958a33696b50b))
* invite people by e-mail; the invitee makes their own account (BP-826) ([#522](https://github.com/rafalpodles/board-planner/issues/522)) ([243e263](https://github.com/rafalpodles/board-planner/commit/243e263700b1628ee93d11a4541958a33696b50b))
* offline licence key verified against compiled-in public keys, Settings → Licence (BP-650) ([20211d1](https://github.com/rafalpodles/board-planner/commit/20211d18ec9479fdbe98b3a3e726a907f4c94d44))
* offline licence key verified against compiled-in public keys, Settings → Licence (BP-650) ([b9ab962](https://github.com/rafalpodles/board-planner/commit/b9ab9629176612c27726a38f5d536af0350da10a))
* offline licence key verified against compiled-in public keys, Settings → Licence (BP-650) ([#520](https://github.com/rafalpodles/board-planner/issues/520)) ([20211d1](https://github.com/rafalpodles/board-planner/commit/20211d18ec9479fdbe98b3a3e726a907f4c94d44))
* reorder_tasks MCP tool puts tasks in a given order (BP-819) ([286e6b2](https://github.com/rafalpodles/board-planner/commit/286e6b289c8c805f8b5d181154b04741a4dff152))
* reorder_tasks MCP tool puts tasks in a given order (BP-819) ([1f56eb5](https://github.com/rafalpodles/board-planner/commit/1f56eb5e51efdd5e618ce845e1ed877c930434a1))


### Bug Fixes

* a failed revoke's dialog survives the list emptying instead of reopening later (BP-826) ([de8bf4e](https://github.com/rafalpodles/board-planner/commit/de8bf4eedf3f6837548e5bd080bc044b704d2319))
* accept the e2e licence key only where the build's own NODE_ENV allows it (BP-650 review) ([28c177a](https://github.com/rafalpodles/board-planner/commit/28c177ad540f458d102a993dd323eb31b4aef8c2))
* agent editor, settings header and mail settings fit a phone (BP-710) ([f94a36f](https://github.com/rafalpodles/board-planner/commit/f94a36f5d0379ad9683ac43717f6a9aeb30a57e8))
* an account taking an address withdraws its pending invitation; lookup revokes only what is pending (BP-826) ([54d4281](https://github.com/rafalpodles/board-planner/commit/54d4281bd5e7928ebbca2c0d5c6664ceb8f3dc43))
* an owner's board never joins an invitation whose link is in somebody's hands; empty-revoke pinned to the row read (BP-827) ([07c81c8](https://github.com/rafalpodles/board-planner/commit/07c81c8b95b04bc7392e1bbdb1071143dc2df113))
* days left counts UTC calendar days, and the notices speak of the licence, not features nothing gates yet (BP-650 review) ([9b64c36](https://github.com/rafalpodles/board-planner/commit/9b64c3608f04d42776dbc8a2facf35de28306f3b))
* keep idle connections open past Railway's edge timeout (BP-814) ([c35a637](https://github.com/rafalpodles/board-planner/commit/c35a6373d0931ea38678ce4bca32eaf321a95a16))
* keep idle connections open past Railway's edge timeout (BP-814) ([d905c97](https://github.com/rafalpodles/board-planner/commit/d905c97c16331e39419924046fbd303d0f52d599))
* keep Node-only boot out of instrumentation's Edge build (BP-822) ([7761bf7](https://github.com/rafalpodles/board-planner/commit/7761bf7594da2565016dbc9815f5a5a895fd460a))
* keep Node-only boot out of instrumentation's Edge build (BP-822) ([ccfc252](https://github.com/rafalpodles/board-planner/commit/ccfc252b1dcb7bd41dd46f86f2c9d01d75d4a1e2))
* keep project-coloured chips readable in both themes, and render four screens dark (BP-702) ([a338d6e](https://github.com/rafalpodles/board-planner/commit/a338d6e16fd0def70cdf3c8b164ebd8d356cbac1))
* keep project-coloured My Tasks and filter chips readable in both themes (BP-702) ([5fbd1c5](https://github.com/rafalpodles/board-planner/commit/5fbd1c55f29688b99e5742f4aa13a20c40d3e793))
* keep project-coloured status and category chips readable in both themes (BP-702) ([e267fd6](https://github.com/rafalpodles/board-planner/commit/e267fd63c6c0c87910aae6e69ff7e168548809a5))
* licence dates read in UTC, the expiry warning names the expiry, rounding pinned (BP-650 review) ([4ef332a](https://github.com/rafalpodles/board-planner/commit/4ef332ab5d2894c86f27899f46d37eb2a8ee72af))
* lookup refuses an invitation whose address is held, without withdrawing it (BP-826) ([c25e657](https://github.com/rafalpodles/board-planner/commit/c25e6575e71a4cb7b063da8a82beeed4f1684a85))
* pending invitation buttons sit under the address on a phone (BP-826) ([736288e](https://github.com/rafalpodles/board-planner/commit/736288efd73204e78083880c0793dc36e08fc8a4))
* point production scripts at the Railway tunnel, not a public URL that is gone (BP-820) ([6ba3589](https://github.com/rafalpodles/board-planner/commit/6ba35899e2ac6808149c546a16555445d8d1bb1e))
* point the private-network error at the Railway tunnel (BP-820) ([3f5ada5](https://github.com/rafalpodles/board-planner/commit/3f5ada5708518c79fb666c6408f299da8b480abf))
* resend re-endorses, revoke stops an acceptance in flight, dead invitations refused early (BP-826) ([964c8d6](https://github.com/rafalpodles/board-planner/commit/964c8d6c66bd1016c50c14338613f95d9ec88395))
* restore only files that still carry the mutation marker, and fail on a run that ran nothing (BP-712) ([07c2bc1](https://github.com/rafalpodles/board-planner/commit/07c2bc133e9b7e487ec2abf70ece9869c4828531))
* role pill wraps under the user's name instead of truncating it at 768px (BP-818) ([3209f4c](https://github.com/rafalpodles/board-planner/commit/3209f4c8f934c7bf40ea9de9fe1dddf50d41d668))
* shorter PM composer placeholder below sm so it fits a phone (BP-817) ([ded9b4c](https://github.com/rafalpodles/board-planner/commit/ded9b4cd3048f2d4958e0dad44b6ec49c0756497))
* shorter PM composer placeholder below sm so it fits a phone (BP-817) ([7c92223](https://github.com/rafalpodles/board-planner/commit/7c92223bbbe66583418507a1913c6ebd5c9f44f9))
* sign-licence refuses bad flags, keys and dates with a message (BP-650 review) ([0e3a7a6](https://github.com/rafalpodles/board-planner/commit/0e3a7a6d7fea804de420f121ca04cf5338df8276))
* sign-licence reports a key that cannot sign instead of a stack (BP-650 review nit) ([29c6e31](https://github.com/rafalpodles/board-planner/commit/29c6e316dfe02383655f5540983fc45060f887c5))
* stop the mutation driver writing once a signal arrives (BP-712) ([aa1335d](https://github.com/rafalpodles/board-planner/commit/aa1335d14d5b463a54a013a54ca988cebe7929e0))
* the Free plan screen claims no feature is gated before one is (BP-650) ([585e1bc](https://github.com/rafalpodles/board-planner/commit/585e1bce80c80f7ae383dc6c93f485f4e9c7de1d))
* the startup line for a key in grace names its end, not features (BP-650 review nit) ([7479a3b](https://github.com/rafalpodles/board-planner/commit/7479a3b569d3b9182a7142c3750d953290e678ba))
* user cards on /settings/users fit and read at tablet width (BP-818) ([3847654](https://github.com/rafalpodles/board-planner/commit/3847654f7b0cb0395ff30347fa4ec23a4581d943))
* user cards on /settings/users fit the content column at tablet width (BP-818) ([8bf5d3f](https://github.com/rafalpodles/board-planner/commit/8bf5d3f5e2d05aeaea3acef4c869c6dac6ff2545))
* withdrawing forgets a link typed in capitals; the held refusal says what the owner can actually do; recording delivery never fails a sent invitation (BP-827) ([e6a265b](https://github.com/rafalpodles/board-planner/commit/e6a265b897e9cee0b22eb8eb076a8f63bba2454c))
* withdrawing invitations never interrupts an address change; acceptance withdraws a re-invite; a deleted inviter backs no board (BP-826) ([8ba75ea](https://github.com/rafalpodles/board-planner/commit/8ba75ea801d73d973a5dff4d6bbad656eeb28441))
* **worker:** close what the ignored-file listing missed: unstattable paths, unreadable directories, nested trees (BP-795 review) ([12a6e34](https://github.com/rafalpodles/board-planner/commit/12a6e342d371e11cfa1fc847688c2f777499dd2a))
* **worker:** don't install git dependencies in the worker's npm commands (BP-812) ([913f239](https://github.com/rafalpodles/board-planner/commit/913f239e774891488dad678550771546e1ec5641))
* **worker:** refuse a gate over ignored files a step wrote since the last gate (BP-795) ([6354dea](https://github.com/rafalpodles/board-planner/commit/6354dea2134dbddf9d78962af45ecbf667cf6be3))
* **worker:** refuse git dependencies in every confined npm command (BP-812) ([4ede02e](https://github.com/rafalpodles/board-planner/commit/4ede02ed7c27699d43072b77625b44fff52a2a37))
* **worker:** remove ignored files a step wrote before each gate (BP-795) ([9e9ad51](https://github.com/rafalpodles/board-planner/commit/9e9ad51e9791a32dc499af9eac404ed57cf1b195))
* **worker:** remove new ignored files a step wrote before each gate instead of refusing (BP-795) ([1bb7e51](https://github.com/rafalpodles/board-planner/commit/1bb7e51188659f26e4eff3ba0e0e3256d4ffbf31))
* **worker:** run the ignored-file listing's git in the C locale so the stderr check reads English (BP-795 review) ([17f1c21](https://github.com/rafalpodles/board-planner/commit/17f1c212e8d7a1dc61e8b6bc69dff917998c5c2b))

## [1.2.1](https://github.com/rafalpodles/board-planner/compare/v1.2.0...v1.2.1) (2026-09-30)


### Bug Fixes

* bump next to 16.3.8 for GHSA-vcvr-r3jv-pc5j (BP-815) ([7f401bb](https://github.com/rafalpodles/board-planner/commit/7f401bb28c5facc55566e6d54cb527875a545a67))
* bump next to 16.3.8 for GHSA-vcvr-r3jv-pc5j (BP-815) ([88777b7](https://github.com/rafalpodles/board-planner/commit/88777b751972b2dfb9f51c57e1b4f4c94f2728c9))
* bump next to 16.3.8 for GHSA-vcvr-r3jv-pc5j and the image SSRF (BP-815) ([#502](https://github.com/rafalpodles/board-planner/issues/502)) ([7f401bb](https://github.com/rafalpodles/board-planner/commit/7f401bb28c5facc55566e6d54cb527875a545a67))
* **worker:** a preflight that failed with no message still blocks claims (BP-793 review) ([5dfbc95](https://github.com/rafalpodles/board-planner/commit/5dfbc954b6b1d18bc86c990b00501794765f2f39))
* **worker:** report a failing sandbox row when preflight could not run (BP-793) ([2076b8e](https://github.com/rafalpodles/board-planner/commit/2076b8e780522e11b6d18d603ad82f707dc31041))
* **worker:** report why preflight could not run instead of the last green report (BP-793) ([da61455](https://github.com/rafalpodles/board-planner/commit/da614556768a8300cc8e1e9aa9dfb52aab873fba))
* **worker:** report why preflight could not run instead of the last green report (BP-793) ([#501](https://github.com/rafalpodles/board-planner/issues/501)) ([da61455](https://github.com/rafalpodles/board-planner/commit/da614556768a8300cc8e1e9aa9dfb52aab873fba))

## [1.2.0](https://github.com/rafalpodles/board-planner/compare/v1.1.2...v1.2.0) (2026-09-30)


### Features

* limit the build and test gates' network to loopback (BP-720) ([9259310](https://github.com/rafalpodles/board-planner/commit/9259310caa2143fd75b8679eba2960af9b8df23a))
* per-request CSP nonce from the proxy, no 'unsafe-inline' in script-src (BP-313) ([ed292ed](https://github.com/rafalpodles/board-planner/commit/ed292ed8479e05ffb9d674d340435f45cf8bae2f))
* per-request CSP nonce, no 'unsafe-inline' scripts, and a violation collector (BP-313) ([a86f70d](https://github.com/rafalpodles/board-planner/commit/a86f70db65201e74c8d59e99f5db4f2cbf1cc1e8))
* per-request CSP nonce, no 'unsafe-inline' scripts, and a violation collector (BP-313) ([#478](https://github.com/rafalpodles/board-planner/issues/478)) ([a86f70d](https://github.com/rafalpodles/board-planner/commit/a86f70db65201e74c8d59e99f5db4f2cbf1cc1e8))
* **worker:** limit the build and test gates' network to loopback (BP-720) ([b1cf37c](https://github.com/rafalpodles/board-planner/commit/b1cf37c625c7e747744381e801c27f261286d132))
* **worker:** limit the build and test gates' network to loopback (BP-720) ([#493](https://github.com/rafalpodles/board-planner/issues/493)) ([b1cf37c](https://github.com/rafalpodles/board-planner/commit/b1cf37c625c7e747744381e801c27f261286d132))


### Bug Fixes

* a blank DIGEST_HOUR means the default 7, not midnight (BP-770) ([3ba4756](https://github.com/rafalpodles/board-planner/commit/3ba4756f7080303e0fa1999e2c15523fb596511c))
* a blank DIGEST_HOUR means the default 7, not midnight (BP-770) ([b6960d7](https://github.com/rafalpodles/board-planner/commit/b6960d701401312e36f2b1b3767e2180a51600cb))
* a blank DIGEST_HOUR means the default 7, not midnight (BP-770) ([#463](https://github.com/rafalpodles/board-planner/issues/463)) ([3ba4756](https://github.com/rafalpodles/board-planner/commit/3ba4756f7080303e0fa1999e2c15523fb596511c))
* a board-feed tick no channel can deliver no longer spends the fan-out cap (BP-735) ([eb2afa3](https://github.com/rafalpodles/board-planner/commit/eb2afa3f2749ca0f5be35ca3bf138e1e03573a71))
* a card dragged within its phase in the agent editor lands where it is dropped (BP-745) ([9681562](https://github.com/rafalpodles/board-planner/commit/9681562af9faabc5c1ed60331f531c83d6ee2ef9))
* a closed save bar no longer holds its last summary (BP-738) ([7f713fb](https://github.com/rafalpodles/board-planner/commit/7f713fb6ff55fbee76422f43d1063df90f251b33))
* a closing flush is the last write, a stuck save stops blocking the queue, a reload keeps criterion keys (BP-729 review round 2) ([7d1d959](https://github.com/rafalpodles/board-planner/commit/7d1d9599b1e4eaeac67c4bc3069885498ea08cf7))
* a criterion added on the task screen keeps the id its save minted (BP-729) ([fa94240](https://github.com/rafalpodles/board-planner/commit/fa94240aa9450521da5482438e4a58c79b0f7fdb))
* a custom field name is checked in the write, so two at once cannot both take it (BP-782 review) ([00ff63b](https://github.com/rafalpodles/board-planner/commit/00ff63b3ef5da400954b76fd7b1820695a5c0c24))
* a due date that is not a date carries no urgency and no text ([8687942](https://github.com/rafalpodles/board-planner/commit/8687942320ea93968a9358ead21ee152d8442063))
* a failed check and a binding error are said under the worker's row, where the fleet table need not be scrolled (BP-689) ([74d7a8c](https://github.com/rafalpodles/board-planner/commit/74d7a8ca41aa6c8a815451bb75fceb815a270936))
* a failing sandbox and a machine with no checkouts are not "taking work", the owner may resume a board pause, and the picker says only the app clones (BP-761, BP-762 review) ([a63c713](https://github.com/rafalpodles/board-planner/commit/a63c713b66277cec25c92e28f9d39412d6dcde3b))
* a field name is compared by case only, the same rule everywhere, and only when it changes (BP-782 review) ([d9a02ad](https://github.com/rafalpodles/board-planner/commit/d9a02ad3cb2f06e96d76078148c5274943b201b6))
* a field name is written only when it changes, and never with a control character (BP-782 review) ([4beec17](https://github.com/rafalpodles/board-planner/commit/4beec17f10f721803b3472d8b3eee1cdd25203e2))
* a gate's kind is fixed, an edit that would break an agent is refused, and agent-blocks refuses what it would otherwise drop (BP-755, BP-743 review) ([e17aba2](https://github.com/rafalpodles/board-planner/commit/e17aba288825960cab9eb2d8e79759428da0e637))
* a late answer carrying the issuance spared at restart never moves the command guard back (BP-762 review) ([ed4ff9e](https://github.com/rafalpodles/board-planner/commit/ed4ff9e8ff821e28602a37150bcbbe98a8dc22aa))
* a link or a branch that changed is recorded even when its shown form did not (BP-742 review) ([b9326c8](https://github.com/rafalpodles/board-planner/commit/b9326c898b6ac53a12fe157e09d746d36e65b1f5))
* a machine name written before registration sanitised it is repaired at boot (BP-425) ([4a64253](https://github.com/rafalpodles/board-planner/commit/4a64253c651fe59e7abe26ce006b28052a7d8015))
* a machine's halt report ages with its heartbeat, so a worker too old to send one is read from its command again (BP-762) ([e463953](https://github.com/rafalpodles/board-planner/commit/e463953e588dffe3512d4d4945d4b9066b9e32f3))
* a machine's name gets its own line on a phone, so its state and link do not squeeze it (BP-761) ([1d9dc93](https://github.com/rafalpodles/board-planner/commit/1d9dc93f43d47a698ac95a192ed75ac1410b8d8c))
* a members read already out when an access change lands no longer puts the list back (BP-784 review) ([2abb29e](https://github.com/rafalpodles/board-planner/commit/2abb29e4c126ef711d4c3ea0f79a56a3f4a34707))
* a palette block dropped below a card's middle lands after it (BP-745 review) ([a71cc3a](https://github.com/rafalpodles/board-planner/commit/a71cc3a68ecd5324447b5d90e5efb67b0363bf8c))
* a pause made at the machine shows on the task, and a switched-off machine says so (BP-762) ([92a1e88](https://github.com/rafalpodles/board-planner/commit/92a1e88c2426f0c8d7d44029dac0f382a2b3426d))
* a picked day reads as that day in every zone (BP-754) ([07af4fd](https://github.com/rafalpodles/board-planner/commit/07af4fd47af56c5d84bc238115c8f690a383d578))
* a picked day reads as that day in every zone, a task names its tab, and the agent pickers say when their list did not load (BP-754, BP-746) ([a311ee0](https://github.com/rafalpodles/board-planner/commit/a311ee0ee96184ca31d00cb22a5e39dc00580c58))
* a picked day reads as that day in every zone, a task names its tab, and the agent pickers say when their list did not load (BP-754, BP-746) ([#469](https://github.com/rafalpodles/board-planner/issues/469)) ([a311ee0](https://github.com/rafalpodles/board-planner/commit/a311ee0ee96184ca31d00cb22a5e39dc00580c58))
* a pinned account makes the menubar look for a gh its last check did not find (BP-733 review) ([95b2f54](https://github.com/rafalpodles/board-planner/commit/95b2f54415f29dd9d94d43240fa9531e1b43742e))
* a PM settings save writes only what it sent, over the MCP list it merged tokens from (BP-786) ([1f12d8d](https://github.com/rafalpodles/board-planner/commit/1f12d8d9bbec231989c4b4757e95bca7ec44089f))
* a posted comment is never shown twice (BP-800) ([214781c](https://github.com/rafalpodles/board-planner/commit/214781c2b216fd0c4bcf0f13ffd1a218926e37ad))
* a posted comment is never shown twice (BP-800) ([#486](https://github.com/rafalpodles/board-planner/issues/486)) ([214781c](https://github.com/rafalpodles/board-planner/commit/214781c2b216fd0c4bcf0f13ffd1a218926e37ad))
* a project or members read that was superseded no longer replaces what the page holds (BP-784) ([7105106](https://github.com/rafalpodles/board-planner/commit/710510696420f13332e004f2ac55e0ef27fad282))
* a project's machine list reads a machine's state the way the task does, and a quiet machine is no longer also "switched off" (BP-762 review) ([26219be](https://github.com/rafalpodles/board-planner/commit/26219be160be4041b6a336cabbdcd09b4ace1ea2))
* a read-only block dialog shows its choices as readable fields, and Delete is offered only to an admin (BP-743 review) ([3e417f7](https://github.com/rafalpodles/board-planner/commit/3e417f74261019aec6a3a4b376e56441cba46993))
* a reclaimed registration stamps its id on the saved halt, and a failing sandbox points at the worker's log too (review nits) ([6919e02](https://github.com/rafalpodles/board-planner/commit/6919e022561c6de890d6d58560f72cd31e2c1539))
* a refused capability change says why per agent and never names another person's personal agent (BP-743 review) ([1fe44b3](https://github.com/rafalpodles/board-planner/commit/1fe44b34303d3722d72f68b178b547c039bc661d))
* a refused delete labels another person's personal agent the way a refused edit does, in a stable order (BP-743 review) ([1b67fce](https://github.com/rafalpodles/board-planner/commit/1b67fcecb9abb4e9344ed6695a3af8b3be98884b))
* a registration that reclaims the same record changes nothing, an outage is said once whatever its cause, and a PM hand-over is described as the one a machine takes (BP-761, BP-762, BP-726 review) ([96d26a0](https://github.com/rafalpodles/board-planner/commit/96d26a016a60fd6bc5ac90a5ebff355771cce86d))
* a repeated identical .failed sync step no longer piles up (BP-724) ([b3beab1](https://github.com/rafalpodles/board-planner/commit/b3beab1071ef37d209fe57c06df1e0b0042908c5))
* a repeated sync failure shows once, and never hides behind a contradicted line (BP-724) ([52a3301](https://github.com/rafalpodles/board-planner/commit/52a33013b86cd92ecf5b2857e1c2cda73129d727))
* a repeated sync failure shows once, and never hides behind a contradicted line (BP-724) ([#479](https://github.com/rafalpodles/board-planner/issues/479)) ([52a3301](https://github.com/rafalpodles/board-planner/commit/52a33013b86cd92ecf5b2857e1c2cda73129d727))
* a run's outcome record survives its project losing the machine mid-run (BP-758) ([a12fbef](https://github.com/rafalpodles/board-planner/commit/a12fbef37bdd8662d9c7345a856b2f2ad9bc3bfa))
* a run's record survives its project losing the machine, and a held run reaches only its own task (BP-758) ([3f99fb3](https://github.com/rafalpodles/board-planner/commit/3f99fb31f9c75de98602a913edcb70312459d3ff))
* a run's record survives its project losing the machine, and a held run reaches only its own task (BP-758) ([#481](https://github.com/rafalpodles/board-planner/issues/481)) ([3f99fb3](https://github.com/rafalpodles/board-planner/commit/3f99fb31f9c75de98602a913edcb70312459d3ff))
* a saved halt belongs to the record it was saved under, a new registration makes it the machine's, and the heartbeat log says what failed and when it recovered (BP-762, BP-726 review) ([c89d8a5](https://github.com/rafalpodles/board-planner/commit/c89d8a59b82145e81b0ecc8a762f934e8862d040))
* a submodule is told apart by git naming its superproject, not by its git-dir's path (BP-734) ([5d9278f](https://github.com/rafalpodles/board-planner/commit/5d9278f96f327df21c331cefea5940604348d62f))
* a task names the browser tab after itself (BP-746) ([5a2774a](https://github.com/rafalpodles/board-planner/commit/5a2774ab755b84516eb887dd0c088ef613598cc1))
* a task reload finishing late no longer paints stale readiness over a focus re-read (BP-806) ([acd31c4](https://github.com/rafalpodles/board-planner/commit/acd31c4d61e1a385e388f1caf7884dd7218f4cc8))
* a task's Agent row says when the agent list has not answered ([6eb3632](https://github.com/rafalpodles/board-planner/commit/6eb3632b2c44326dc1bae3ee70437503338190b3))
* a waiting closing flush survives the page unloading, bfcache keeps queued saves, the rewrite row counts changes (BP-729 review round 3) ([c86c0d3](https://github.com/rafalpodles/board-planner/commit/c86c0d3011c7ab383085eab765649af440b4026d))
* a worker with no claude or npm claims nothing, and every tool path is pinned at the wiring (BP-733 review) ([e33c5c1](https://github.com/rafalpodles/board-planner/commit/e33c5c158ab6347398ee85aaf9917ab2f7378ad5))
* agent-blocks API refuses a gate kind, model or capability no worker runs, and an edit can set a step's model and capability (BP-755, BP-743) ([3eaf8e7](https://github.com/rafalpodles/board-planner/commit/3eaf8e71ac67acc4195d13fa933e9aaa3c3576d5))
* an assigned machine's run record is not narrowed by its run (BP-758 review) ([8b95d8a](https://github.com/rafalpodles/board-planner/commit/8b95d8a880aa7ce01d8274960f32855db09f6991))
* an empty superproject answer no longer makes a submodule a repository (BP-734 review) ([033bf77](https://github.com/rafalpodles/board-planner/commit/033bf77e55acbf1bb889979e410c46a8a2e98b60))
* an id sent in upper case is written and audited under the id as stored (BP-782 review) ([7065340](https://github.com/rafalpodles/board-planner/commit/706534059fbc2db2c74a624484fef1d651534070))
* an unsaved estimate choice of a removed field falls back to the saved one, not to None (BP-785 review) ([5693cd7](https://github.com/rafalpodles/board-planner/commit/5693cd7a240cc0a458843c550cba96ef315b6097))
* board access can be changed only once the list has been read, and says so when it cannot be (BP-784 review) ([7b9bef4](https://github.com/rafalpodles/board-planner/commit/7b9bef4b5ed8e81f4c84dc8b4b839c6c325e1996))
* board access waits for Save and every grant is audited (BP-741) ([6c2766e](https://github.com/rafalpodles/board-planner/commit/6c2766ef7a961f61b1414aa3a972ac3e98db4d85))
* bump nodemailer to 10 for GHSA-v53p-9fqp-m79j (BP-805) ([b0af8af](https://github.com/rafalpodles/board-planner/commit/b0af8af028748f92a2d01966eea13de05c310bdf))
* bump nodemailer to 10 for GHSA-v53p-9fqp-m79j (BP-805) ([ca5ee35](https://github.com/rafalpodles/board-planner/commit/ca5ee35b4959cfb2bb3541db4056da18d3be8610))
* bump nodemailer to 10 for GHSA-v53p-9fqp-m79j (BP-805) ([#487](https://github.com/rafalpodles/board-planner/issues/487)) ([b0af8af](https://github.com/rafalpodles/board-planner/commit/b0af8af028748f92a2d01966eea13de05c310bdf))
* **ci:** name an unsigned tarball reaper instead of failing on the assignment (BP-796 review) ([0e1fc48](https://github.com/rafalpodles/board-planner/commit/0e1fc48e6450c90d2ebc213e7e2605820a21a969))
* **ci:** read the reaper's signature before grepping it, so pipefail cannot fail a signed release (BP-796 review) ([51f40e4](https://github.com/rafalpodles/board-planner/commit/51f40e42c712c28812624214347c93400837f436))
* classify the repository URL as it is typed (BP-739) ([479db37](https://github.com/rafalpodles/board-planner/commit/479db371080b25a110d323ebfdf4ed75936e6c00))
* classify the repository URL as it is typed (BP-739) ([#472](https://github.com/rafalpodles/board-planner/issues/472)) ([479db37](https://github.com/rafalpodles/board-planner/commit/479db371080b25a110d323ebfdf4ed75936e6c00))
* classify the repository URL as it is typed, the way the server will (BP-739) ([81ea634](https://github.com/rafalpodles/board-planner/commit/81ea63400fcb54952ec051b8542e9bf2735f88f2))
* dedupe a repeated sync step against its project's latest line only (BP-724 review) ([89d60cc](https://github.com/rafalpodles/board-planner/commit/89d60cc8819cf0c2fd04527c4f77de059bbc5570))
* deleting a project drops its grants, with a cleanup for orphans left earlier (BP-790) ([da31241](https://github.com/rafalpodles/board-planner/commit/da3124114e077fc88e650c621a54c6c25bdaf109))
* deleting a project drops its grants, with a cleanup for orphans left earlier (BP-790) ([11fe5bb](https://github.com/rafalpodles/board-planner/commit/11fe5bb5f1429787ff4b0140200f88345a5aa5b9))
* deleting a project drops its grants, with a cleanup for orphans left earlier (BP-790) ([#477](https://github.com/rafalpodles/board-planner/issues/477)) ([da31241](https://github.com/rafalpodles/board-planner/commit/da3124114e077fc88e650c621a54c6c25bdaf109))
* deleting a project drops what other collections hold about it (BP-792) ([b5f2d61](https://github.com/rafalpodles/board-planner/commit/b5f2d61e28fb050e83b0dac7d880f3e271409cdd))
* deleting a project removes what names it, and never widens a token's scope (BP-792) ([b5d74f0](https://github.com/rafalpodles/board-planner/commit/b5d74f00110369792646b66a169e0cc4228b73b4))
* deleting a project removes what names it, and never widens a token's scope (BP-792) ([#483](https://github.com/rafalpodles/board-planner/issues/483)) ([b5d74f0](https://github.com/rafalpodles/board-planner/commit/b5d74f00110369792646b66a169e0cc4228b73b4))
* deny on-behalf fetchers in loopback gates and pin npm's git and proxy (BP-720 review) ([25c918d](https://github.com/rafalpodles/board-planner/commit/25c918de7cdd7063cfea0493fcc5aa67733305f3))
* deny the launch and AppleEvent services inside the agent sandbox (BP-807) ([37415ed](https://github.com/rafalpodles/board-planner/commit/37415ed02d783beb0d8cd4e047d44b4f2afa2f23))
* **deps:** bump mongoose to 9.10.3 for GHSA-664h-wqgq-64gw (BP-360) ([5529030](https://github.com/rafalpodles/board-planner/commit/552903076e16c1f01bcf373e0c5c57e3e6e72148))
* **deps:** bump mongoose to 9.10.3 for GHSA-664h-wqgq-64gw (BP-360) ([e0c71fe](https://github.com/rafalpodles/board-planner/commit/e0c71fedb4a6f72085c11784e4ea8b168c229d08))
* **deps:** bump mongoose to 9.10.3 for GHSA-664h-wqgq-64gw (BP-360) ([#473](https://github.com/rafalpodles/board-planner/issues/473)) ([5529030](https://github.com/rafalpodles/board-planner/commit/552903076e16c1f01bcf373e0c5c57e3e6e72148))
* editing a step shows its model and what it may touch, read-only for a reader who may not change it (BP-743) ([43c02fd](https://github.com/rafalpodles/board-planner/commit/43c02fdbc8bec11a908aeed284769a17a3230751))
* empty the comment composer at send so an earlier read cannot show the text twice (BP-800) ([163b07d](https://github.com/rafalpodles/board-planner/commit/163b07da24e8be86c4921b563abc0ce5176faa54))
* every notification that names its own task gives the digest a whole sentence without it (BP-725) ([bb56831](https://github.com/rafalpodles/board-planner/commit/bb568315a71f0e2d5f92887fab4ef7f03cc91ec4))
* every person connects and lists their own machines in Settings, and reaches each one's projects from there (BP-761) ([d0f97ae](https://github.com/rafalpodles/board-planner/commit/d0f97ae1f11f700614926a10cf77955ce80ace5b))
* every proxied request gets a fresh nonce, prefetches included (BP-313 review) ([24453ef](https://github.com/rafalpodles/board-planner/commit/24453ef4c14d04a9d002d207a8d120a14e1b7492))
* gh, claude and npm are spawned by resolved absolute path, not by name (BP-733) ([06f6164](https://github.com/rafalpodles/board-planner/commit/06f6164d35fcfec2cb9cb788e359c86399a59fb5))
* gh, claude and npm are spawned by resolved absolute path, not by name (BP-733) ([2cbbd2b](https://github.com/rafalpodles/board-planner/commit/2cbbd2b7941922b37cc41dbb8a341946ce97dba5))
* gh, claude and npm are spawned by resolved absolute path, not by name (BP-733) ([#474](https://github.com/rafalpodles/board-planner/issues/474)) ([06f6164](https://github.com/rafalpodles/board-planner/commit/06f6164d35fcfec2cb9cb788e359c86399a59fb5))
* history records acceptance criteria changes and names agents (BP-729, BP-730) ([c44c928](https://github.com/rafalpodles/board-planner/commit/c44c928c387b7e83ab55d2185148ffb2c97a3095))
* history records acceptance criteria changes and names agents (BP-729, BP-730) ([346fcd8](https://github.com/rafalpodles/board-planner/commit/346fcd893d992cba8374c44e75af0aa2dd5a33e5))
* history records acceptance criteria changes and names agents (BP-729, BP-730) ([#465](https://github.com/rafalpodles/board-planner/issues/465)) ([c44c928](https://github.com/rafalpodles/board-planner/commit/c44c928c387b7e83ab55d2185148ffb2c97a3095))
* hold the count bound open, and say nothing about an empty header (BP-774 review) ([c4ac782](https://github.com/rafalpodles/board-planner/commit/c4ac7825065b4d233354431fd8318801b42de2ff))
* keep a row with unsaved edits on screen, and classify against the saved GitLab host (BP-739) ([f34ffe8](https://github.com/rafalpodles/board-planner/commit/f34ffe8a0e6850f016df4affeb97c8010d016caf))
* keep the e2e server's idle connections open, close the connection behind a 413, and log a client hang-up as one (BP-802) ([22ac3c0](https://github.com/rafalpodles/board-planner/commit/22ac3c0c9cd394517baff9dcb53492ca3c88def5))
* key order is no change, null still clears a field, and demo rows carry their lines (BP-742 review) ([aa8f85e](https://github.com/rafalpodles/board-planner/commit/aa8f85ee9d2e5d20d26a9dd27777fb245a6a642f))
* let work on a replaced Mongo client finish before closing it (BP-789) ([a371114](https://github.com/rafalpodles/board-planner/commit/a3711141b899ed9303014217d295302dd33d2992))
* let work on a replaced Mongo client finish before closing it (BP-789) ([554a7ca](https://github.com/rafalpodles/board-planner/commit/554a7ca6a88ba26e0691951390a39c3ebd519a32))
* let work on a replaced Mongo client finish before closing it (BP-789) ([#476](https://github.com/rafalpodles/board-planner/issues/476)) ([a371114](https://github.com/rafalpodles/board-planner/commit/a3711141b899ed9303014217d295302dd33d2992))
* loading older PM messages cannot duplicate a page, fails visibly, and survives a refresh (BP-787) ([d079c3a](https://github.com/rafalpodles/board-planner/commit/d079c3a387964d2ca365e172fbd604310afe8f17))
* loading older PM messages keeps the reader's place, and a refresh clears the failed-load note (review nits) ([e72cd25](https://github.com/rafalpodles/board-planner/commit/e72cd2546b5fca9722d9e5a5cea4d5686edbc299))
* match minted criterion ids by client key and save one at a time, cap rows per rewrite, show criteria whole (BP-729 review) ([b8bf718](https://github.com/rafalpodles/board-planner/commit/b8bf718c54ab4d5a7eb8ddaa3d948336b4a20988))
* MCP OAuth connect, callback and disconnect write only their own fields and are audited (BP-782) ([c7b7353](https://github.com/rafalpodles/board-planner/commit/c7b73533bd51aae61d8bb4a80850e23a61011307))
* members connect their own machines, and a machine's halt and failures read as they are (BP-761, BP-762, BP-689, BP-726, BP-425) ([ee27011](https://github.com/rafalpodles/board-planner/commit/ee270114816ef42631b0f2260535d63e0536f1b9))
* members connect their own machines, and a machine's halt and failures read as they are (BP-761, BP-762, BP-689, BP-726, BP-425) ([#462](https://github.com/rafalpodles/board-planner/issues/462)) ([ee27011](https://github.com/rafalpodles/board-planner/commit/ee270114816ef42631b0f2260535d63e0536f1b9))
* **menubar:** give a Homebrew git osxkeychain back for the clone step (BP-798) ([8a863ab](https://github.com/rafalpodles/board-planner/commit/8a863ab3158400d1df712bc8b55ec09c783cdd81))
* **menubar:** keep Apple git's osxkeychain helper in the app's git environment (BP-798) ([5af8d61](https://github.com/rafalpodles/board-planner/commit/5af8d6182933ea21db5bcd12f711106e928e8c9b))
* **menubar:** keep the operator's keychain credential helper for clones (BP-798) ([e880f1b](https://github.com/rafalpodles/board-planner/commit/e880f1b7b393e938ce1890f12205a08a2b5114da))
* **menubar:** keep the operator's keychain credential helper for clones (BP-798) ([#499](https://github.com/rafalpodles/board-planner/issues/499)) ([e880f1b](https://github.com/rafalpodles/board-planner/commit/e880f1b7b393e938ce1890f12205a08a2b5114da))
* **menubar:** read the operator's helper through includes and the XDG file (BP-798 review) ([355628c](https://github.com/rafalpodles/board-planner/commit/355628ce8849dafd6c13e37cca7c0aa0af9a033c))
* **menubar:** see URL-scoped credential helpers before adding osxkeychain (BP-798 review) ([045020a](https://github.com/rafalpodles/board-planner/commit/045020a3cb3fc4e64a641a2c5344a85a442f10d6))
* name the loopback-only network only when the gate was sandboxed (BP-720 review) ([b1ad45f](https://github.com/rafalpodles/board-planner/commit/b1ad45f1aa691d6e7bf0215de7062ee2f95fa356))
* nothing a URL or a typed name carries can leak into or forge an audit line (BP-742 review) ([930bc63](https://github.com/rafalpodles/board-planner/commit/930bc630c89965abf40ab80cdc8e06f59d2299d0))
* null clears every settings field, a name cannot be left empty, and capability URLs show only where they point (BP-742 review) ([c7db657](https://github.com/rafalpodles/board-planner/commit/c7db657678dcc3715dab7b0a07fbbd09ba22e9b9))
* OAuth fields are written only to the server at the address they were fetched for (BP-782 review) ([11d51bc](https://github.com/rafalpodles/board-planner/commit/11d51bccbf20cd918a41cf0eeee012af5229711e))
* one mail reason under the grid, linked to the profile and to the controls it explains (BP-735) ([54d8d74](https://github.com/rafalpodles/board-planner/commit/54d8d74339054f211b50c3118437f77483ce51a2))
* one's own step-down waits when a change before it was refused (BP-741 review) ([a9401ad](https://github.com/rafalpodles/board-planner/commit/a9401ad6161831a00b43e19525625491148925cf))
* orphan-grant cleanup script does not build indexes from a laptop (BP-790) ([a5492df](https://github.com/rafalpodles/board-planner/commit/a5492dfe80e687324c4d43b84af96b022b5ee4b0))
* orphan-grant scan reads grants before their parents (BP-790 review) ([b97782c](https://github.com/rafalpodles/board-planner/commit/b97782c4ff57e280324c159280e1933d8460a676))
* pin npm's node-options, strict-ssl and umask for the confined npm commands (BP-720 review) ([3ef5130](https://github.com/rafalpodles/board-planner/commit/3ef5130571f69a48f8c448a5acf997649b767637))
* pin the quiet period off its boundary, and name what the bound does not do (BP-774 review) ([1b23af8](https://github.com/rafalpodles/board-planner/commit/1b23af86d870edc955478d6c87274b0f3e875095))
* PM chat paging — no phantom older page, no duplicated page, and a refresh keeps what was loaded (BP-752, BP-787) ([5726529](https://github.com/rafalpodles/board-planner/commit/572652997919e8f74a63e5797aec6877dc032788))
* PM chat paging — no phantom older page, no duplicated page, and a refresh keeps what was loaded (BP-752, BP-787) ([#464](https://github.com/rafalpodles/board-planner/issues/464)) ([5726529](https://github.com/rafalpodles/board-planner/commit/572652997919e8f74a63e5797aec6877dc032788))
* project settings save bar, staged access and default agent, and an audit log with values (BP-738, BP-740, BP-741, BP-742) ([208abd0](https://github.com/rafalpodles/board-planner/commit/208abd01770143c2ee062918d928330a2f400f03))
* project settings save bar, staged access and default agent, and an audit log with values (BP-738, BP-740, BP-741, BP-742) ([#459](https://github.com/rafalpodles/board-planner/issues/459)) ([208abd0](https://github.com/rafalpodles/board-planner/commit/208abd01770143c2ee062918d928330a2f400f03))
* recognise a submodule behind a moved .git or in the legacy layout (BP-734) ([7f4ff45](https://github.com/rafalpodles/board-planner/commit/7f4ff4535f4bc25ab1071ebb40ddcc97fe54f9e4))
* recognise a submodule behind a moved .git or in the legacy layout (BP-734) ([#482](https://github.com/rafalpodles/board-planner/issues/482)) ([7f4ff45](https://github.com/rafalpodles/board-planner/commit/7f4ff4535f4bc25ab1071ebb40ddcc97fe54f9e4))
* refuse a run that leaves files git cannot see except by the repository's own .gitignore (BP-640) ([46325ea](https://github.com/rafalpodles/board-planner/commit/46325ea165c1c5732877dc8899d3d8e60af7c52c))
* refuse a run that leaves files git cannot see except by the repository's own .gitignore (BP-640) ([#480](https://github.com/rafalpodles/board-planner/issues/480)) ([46325ea](https://github.com/rafalpodles/board-planner/commit/46325ea165c1c5732877dc8899d3d8e60af7c52c))
* refuse a second comment post while one is in flight, and cover the phone bar's restore (BP-800 review) ([6329216](https://github.com/rafalpodles/board-planner/commit/63292160b4a64bd5b4f7c9c3d6e77f304d00eca7))
* refuse deleting a board's only owner and drop a deleted user's grants (BP-765) ([de59d3a](https://github.com/rafalpodles/board-planner/commit/de59d3ac05f7aa40364cd24b3564a4aefa2c2aba))
* refuse deleting a board's only owner and drop a deleted user's grants (BP-765) ([2b6d9ec](https://github.com/rafalpodles/board-planner/commit/2b6d9eccc19fe6ad68e2c42fb6f64551296bf1f0))
* refuse deleting a board's only owner and drop a deleted user's grants (BP-765) ([#471](https://github.com/rafalpodles/board-planner/issues/471)) ([de59d3a](https://github.com/rafalpodles/board-planner/commit/de59d3ac05f7aa40364cd24b3564a4aefa2c2aba))
* repairing the name of a machine with no recorded owner keeps the owner it names (review) ([31911f6](https://github.com/rafalpodles/board-planner/commit/31911f6bacc94add8562f8f1d484245a57b7b086))
* run history shows every value whole instead of truncating it (BP-799 review) ([19f1957](https://github.com/rafalpodles/board-planner/commit/19f1957751acdbad6591601b4898dda15bb3f607))
* run history shows the table only where names fit on two lines (BP-799 review) ([6b6c0a3](https://github.com/rafalpodles/board-planner/commit/6b6c0a322ffd0cad0c2f3593adbfae3811a52ac4))
* settings writes are atomic and audited, and a PM save keeps what it did not send (BP-782, BP-786) ([3778a02](https://github.com/rafalpodles/board-planner/commit/3778a026b2c8219e49ad4cc936ae6c252eb20b19))
* settings writes are atomic and audited, and a PM save keeps what it did not send (BP-782, BP-786) ([#461](https://github.com/rafalpodles/board-planner/issues/461)) ([3778a02](https://github.com/rafalpodles/board-planner/commit/3778a026b2c8219e49ad4cc936ae6c252eb20b19))
* stepping down is saved last, and staged access cannot be changed mid-save (BP-741 review) ([3c79dd2](https://github.com/rafalpodles/board-planner/commit/3c79dd2a7655690281e968aff08e5f2c7a175602))
* the agent editor shows and guards a step's model and access, reorders by drag, and refuses gate kinds no worker runs (BP-743, BP-745, BP-755) ([54ba1b2](https://github.com/rafalpodles/board-planner/commit/54ba1b2e58a937780f218ac4d610984d263fa724))
* the agent editor shows and guards a step's model and access, reorders by drag, and refuses gate kinds no worker runs (BP-743, BP-745, BP-755) ([#466](https://github.com/rafalpodles/board-planner/issues/466)) ([54ba1b2](https://github.com/rafalpodles/board-planner/commit/54ba1b2e58a937780f218ac4d610984d263fa724))
* the agent row names what the task carries while the list loads ([096f2b2](https://github.com/rafalpodles/board-planner/commit/096f2b2470f4ea069545c9059697a78fb5157daa))
* the audit reports what a write stored, and a failure after it cannot lose the entry (BP-742 review) ([a3bf6ed](https://github.com/rafalpodles/board-planner/commit/a3bf6ed78704bfafa1aa9fe5f9bc523cea350cf8))
* the block dialog announces a refusal and keeps a stored gate model it does not offer (BP-743 review) ([b39616e](https://github.com/rafalpodles/board-planner/commit/b39616ee1b651406f9befbc441b7962adc8f70a0))
* the board feed spends its cap only on people it can reach, the digest names each task once, and the grid closes e-mail where nothing can be sent (BP-735, BP-725) ([a400f9a](https://github.com/rafalpodles/board-planner/commit/a400f9abd595d138c0e89f901759269aebab5420))
* the board feed spends its cap only on people it can reach, the digest names each task once, and the grid closes e-mail where nothing can be sent (BP-735, BP-725) ([#470](https://github.com/rafalpodles/board-planner/issues/470)) ([a400f9a](https://github.com/rafalpodles/board-planner/commit/a400f9abd595d138c0e89f901759269aebab5420))
* the daily digest box closes where the e-mail column does (BP-735) ([1debb75](https://github.com/rafalpodles/board-planner/commit/1debb75dbbd06bfa2e3d83bd27d9118ca27d1cf6))
* the default agent picker describes only an agent it offers ([243cabb](https://github.com/rafalpodles/board-planner/commit/243cabbae69d66e597ff8dbdae35612bf3d36e9c))
* the default agent picker says when the agent list has not answered ([9e6d9cd](https://github.com/rafalpodles/board-planner/commit/9e6d9cd2118cbe5b769f2e6b33ecb21ec5e63922))
* the default agent waits for Save and is audited (BP-740) ([71bc736](https://github.com/rafalpodles/board-planner/commit/71bc736b48dc7bcf370a30cbea5200928eff73bb))
* the digest prints a linked or newly created task's key once (BP-725) ([f0fba37](https://github.com/rafalpodles/board-planner/commit/f0fba37643172a81c58427aac2cc36c40660cc25))
* the fleet console and a project's machine list say what a machine did to itself, and which one is switched off (BP-762) ([150a985](https://github.com/rafalpodles/board-planner/commit/150a98501058af89d2c721b5ba66c2ff79579c9c))
* the hint says a self-hosted GitLab is recognised once its host is saved (BP-739) ([8235348](https://github.com/rafalpodles/board-planner/commit/82353485bf3a78e561c47661408d87ecd19b7926))
* the ignored-header warning names how many entries it carried (BP-774) ([1adaff6](https://github.com/rafalpodles/board-planner/commit/1adaff650adaa5c44c415930ceb1b444f103b0a0))
* the ignored-header warning reports how many entries it carried (BP-774) ([316fa0d](https://github.com/rafalpodles/board-planner/commit/316fa0db960044d8d6a4860d140733d82eb75f7d))
* the instance run history fits its card at 1280 px and on a phone (BP-799) ([364f46d](https://github.com/rafalpodles/board-planner/commit/364f46df201e21eb3fb8bff60de758bbdaff90ef))
* the instance run history shows every value whole at any width (BP-799) ([7112d86](https://github.com/rafalpodles/board-planner/commit/7112d86f688477e6fa77a252ad1239cff47af45a))
* the instance run history shows every value whole at any width (BP-799) ([#488](https://github.com/rafalpodles/board-planner/issues/488)) ([7112d86](https://github.com/rafalpodles/board-planner/commit/7112d86f688477e6fa77a252ad1239cff47af45a))
* the machine picker says a machine without the app gets no checkout from a tick, not that nothing reaches it (review) ([58e5356](https://github.com/rafalpodles/board-planner/commit/58e5356c88922fff7b4598eac6b44a58dc15c533))
* the menubar looks for a recorded tool again once it is gone, and says how (BP-733 review) ([9e3606c](https://github.com/rafalpodles/board-planner/commit/9e3606c8505506b638c559ab84a67b652e501005))
* the menubar spawns git and gh by the paths preflight resolved (BP-733) ([4ebcf9d](https://github.com/rafalpodles/board-planner/commit/4ebcf9d51f8cae5236e3b815cfe01b9b6856168c))
* the notification grid closes its e-mail column where nothing could be sent (BP-735) ([02f2d4c](https://github.com/rafalpodles/board-planner/commit/02f2d4c974257132a067ae3b90cfc84006d4a65b))
* the PM chat offers older messages only when there are some (BP-752) ([c184712](https://github.com/rafalpodles/board-planner/commit/c1847120b43d774c4e614794b1b950d16b167e72))
* the PM launcher clears the save bar at the end of the page and on a phone (BP-783) ([f6598aa](https://github.com/rafalpodles/board-planner/commit/f6598aa47f3e8af11e804448b04cff41101aff6e))
* the project audit log records each setting before and after (BP-742) ([58ccddf](https://github.com/rafalpodles/board-planner/commit/58ccddf3b2d5ab2cbdfd22a0c0cf72f78b3f7ab9))
* the save bar clears the PM launcher, superseded reads change nothing, and the estimate field waits for Save (BP-783, BP-784, BP-785) ([942781f](https://github.com/rafalpodles/board-planner/commit/942781f0d22b75e427c56014a92a851b80c3acbc))
* the save bar clears the PM launcher, superseded reads change nothing, and the estimate field waits for Save (BP-783, BP-784, BP-785) ([#460](https://github.com/rafalpodles/board-planner/issues/460)) ([942781f](https://github.com/rafalpodles/board-planner/commit/942781f0d22b75e427c56014a92a851b80c3acbc))
* the save bar rests at the foot of the page on a short section, and its buttons wrap clear of the launcher (BP-783 review) ([2f3d138](https://github.com/rafalpodles/board-planner/commit/2f3d1381942ed7f7786dcba61c33ba9954394b97))
* the shipped plist names every value to fill, and a worker left with the placeholder address says so (BP-761) ([a34b467](https://github.com/rafalpodles/board-planner/commit/a34b4678b8d48b2b8a8f2739f7da6240eeccd02c))
* the sprint estimate field waits for Save like the rest of the page (BP-785) ([b92095a](https://github.com/rafalpodles/board-planner/commit/b92095afd086052a30f2e37bc4938088778b987b))
* the worker reports who halted it, and a restart keeps what was paused or resumed on the machine (BP-762) ([b3b93ce](https://github.com/rafalpodles/board-planner/commit/b3b93cef1b1680873ace73fb5c15f21c8c6d1332))
* the worker says an unreachable server once per outage, and its missing-token message is right (BP-726, BP-761) ([5531892](https://github.com/rafalpodles/board-planner/commit/55318928a2e74e296f586a82f729829c39a528c6))
* three flaky tests, and the product races behind two of them (BP-806, BP-811, BP-802) ([ee47f68](https://github.com/rafalpodles/board-planner/commit/ee47f68628e7b03a8a473733491aed44e736c7ee))
* three flaky tests, and the product races behind two of them (BP-806, BP-811, BP-802) ([#500](https://github.com/rafalpodles/board-planner/issues/500)) ([ee47f68](https://github.com/rafalpodles/board-planner/commit/ee47f68628e7b03a8a473733491aed44e736c7ee))
* webhook, team channel and custom field edits are written in one step and audited from it (BP-782) ([a517433](https://github.com/rafalpodles/board-planner/commit/a5174332f325a8074ffc48aa407ad07afadc5607))
* **worker:** a no-task outbox line is not held by another project's hold (BP-797 review) ([07e1cc3](https://github.com/rafalpodles/board-planner/commit/07e1cc3a274ca7f4a891e3cd5a738046a98275b2))
* **worker:** a task the board refuses for now holds back only its own reports (BP-797) ([b780835](https://github.com/rafalpodles/board-planner/commit/b780835b162a78850b60206aa1b9bef0b6292bfd))
* **worker:** a task the board refuses holds back only its own reports (BP-797) ([4fd48f7](https://github.com/rafalpodles/board-planner/commit/4fd48f7bbfd5957ee876ac95410148599de23031))
* **worker:** a task the board refuses holds back only its own reports (BP-797) ([#485](https://github.com/rafalpodles/board-planner/issues/485)) ([4fd48f7](https://github.com/rafalpodles/board-planner/commit/4fd48f7bbfd5957ee876ac95410148599de23031))
* **worker:** allow one worker per state directory (BP-808) ([b13a8e8](https://github.com/rafalpodles/board-planner/commit/b13a8e8d5018e5e3eb4b9b3f7ab6b0596104b5df))
* **worker:** allow one worker per state directory (BP-808) ([ffaef2f](https://github.com/rafalpodles/board-planner/commit/ffaef2ff856f455006944c1dae21a3d3e4f14807))
* **worker:** allow one worker per state directory (BP-808) ([#497](https://github.com/rafalpodles/board-planner/issues/497)) ([b13a8e8](https://github.com/rafalpodles/board-planner/commit/b13a8e8d5018e5e3eb4b9b3f7ab6b0596104b5df))
* **worker:** an outage stops the outbox flush again; only a scoped refusal narrows the hold (BP-797 review) ([15903ea](https://github.com/rafalpodles/board-planner/commit/15903ea27b7ae5f54e946a5dcff7fb8a08a3c757))
* **worker:** confine a sandboxed process's signals to its own sandbox (BP-809) ([c901998](https://github.com/rafalpodles/board-planner/commit/c9019989714e39745ae4ba47676dee73401b6bf9))
* **worker:** confine a sandboxed process's signals to its own sandbox (BP-809) ([4cec4c8](https://github.com/rafalpodles/board-planner/commit/4cec4c8ac13ff2008c894fbf88a6e36843a8261d))
* **worker:** confine a sandboxed process's signals to its own sandbox (BP-809) ([#495](https://github.com/rafalpodles/board-planner/issues/495)) ([c901998](https://github.com/rafalpodles/board-planner/commit/c9019989714e39745ae4ba47676dee73401b6bf9))
* **worker:** confine to the worktree recorded at creation, and never delete through its path (BP-804) ([3ef3a77](https://github.com/rafalpodles/board-planner/commit/3ef3a772a219ec0eb99cb8803763470574bc039a))
* **worker:** confine to the worktree recorded at creation, and never delete through its path (BP-804) ([#490](https://github.com/rafalpodles/board-planner/issues/490)) ([3ef3a77](https://github.com/rafalpodles/board-planner/commit/3ef3a772a219ec0eb99cb8803763470574bc039a))
* **worker:** confine to the worktree recorded at creation, not its path resolved again (BP-804) ([32985db](https://github.com/rafalpodles/board-planner/commit/32985dbcb9c7e9dc8e791d1c4814b88e587c118e))
* **worker:** derive the worktree pin from the main clone and keep ignoreStat from setting flags (BP-794 review) ([c16a2ac](https://github.com/rafalpodles/board-planner/commit/c16a2ac59ef94370f1f7edeef8587faa79d1d551))
* **worker:** judge hidden files against the base commit's own ignore rules (BP-640 review) ([20fd0d6](https://github.com/rafalpodles/board-planner/commit/20fd0d694e51a71523bdeacc91662272ac8fc9cf))
* **worker:** keep a submodule pointer change visible to status (BP-803 review) ([9ddf81b](https://github.com/rafalpodles/board-planner/commit/9ddf81b4241b850e83833ba54bded50735886cb5))
* **worker:** keep a worktree refused before a step, and report a swap as tampering (BP-804 review) ([5af426e](https://github.com/rafalpodles/board-planner/commit/5af426e50a4621bdd6f0d6239f4f31ba5206e0be))
* **worker:** kill every process a confined spawn leaves behind (BP-796) ([8acfd21](https://github.com/rafalpodles/board-planner/commit/8acfd21566490f596e2516984b218e7ac0043e92))
* **worker:** kill every process a confined spawn leaves behind (BP-796) ([e8d218b](https://github.com/rafalpodles/board-planner/commit/e8d218b95bd970f42fc587c23014e6470d5ddfa7))
* **worker:** kill every process a confined spawn leaves behind (BP-796) ([#492](https://github.com/rafalpodles/board-planner/issues/492)) ([8acfd21](https://github.com/rafalpodles/board-planner/commit/8acfd21566490f596e2516984b218e7ac0043e92))
* **worker:** let a quarantined or foreign-owned reaper give way, sign the tarball's (BP-796) ([aa74dfa](https://github.com/rafalpodles/board-planner/commit/aa74dfaf305c2a9e61be6b650882e20d0ec16099))
* **worker:** make jest fall back without watchman inside the sandbox (BP-813) ([fe2dbcd](https://github.com/rafalpodles/board-planner/commit/fe2dbcda8556b560d998a792d085c4380119d28f))
* **worker:** make jest fall back without watchman inside the sandbox (BP-813) ([#498](https://github.com/rafalpodles/board-planner/issues/498)) ([fe2dbcd](https://github.com/rafalpodles/board-planner/commit/fe2dbcda8556b560d998a792d085c4380119d28f))
* **worker:** mirror core.ignoreCase and read the base tree in one call when judging hidden files (BP-640 review) ([0729d08](https://github.com/rafalpodles/board-planner/commit/0729d087ca2253aaaafddb6d7df1c793bfa6079b))
* **worker:** narrow a pre-existing lock file and replace the pid file by rename (BP-808 review) ([9f6ece4](https://github.com/rafalpodles/board-planner/commit/9f6ece4d63659b0d02694ac088e5e80d74cc58cc))
* **worker:** never hand git a worktree path to delete, and name each attempt afresh (BP-804) ([bdbe5a9](https://github.com/rafalpodles/board-planner/commit/bdbe5a90626b3f32c0d4011d7d5d60d0678ce95d))
* **worker:** pin each worktree's git dir and refuse a rewritten .git file or new index flags (BP-794) ([c6e06ec](https://github.com/rafalpodles/board-planner/commit/c6e06ecc6e8dec573b8fa7b2fa73ff6e659ba5c0))
* **worker:** pin each worktree's git dir from the main clone and refuse a rewritten .git or new index flags (BP-794) ([c2e3ca2](https://github.com/rafalpodles/board-planner/commit/c2e3ca208ce9ac365803198de3a4bc33e9bc357b))
* **worker:** pin git to the worktree's own admin directory (BP-794) ([#484](https://github.com/rafalpodles/board-planner/issues/484)) ([c2e3ca2](https://github.com/rafalpodles/board-planner/commit/c2e3ca208ce9ac365803198de3a4bc33e9bc357b))
* **worker:** read base .gitignore blobs byte-exact and judge listed directories in linear time (BP-640 review) ([3ff3b60](https://github.com/rafalpodles/board-planner/commit/3ff3b601c12dbe83cd5d09567db1dd05fdfee8d1))
* **worker:** reap a crashed worker's survivors and ship the reaper built (BP-796) ([6ab6e1e](https://github.com/rafalpodles/board-planner/commit/6ab6e1ec7beea2b5172562d1a32be6021b63fac7))
* **worker:** refuse a nested git repository before any call spawns into it (BP-803) ([c9f635c](https://github.com/rafalpodles/board-planner/commit/c9f635c0980fdc9e7eb441c6bd925a3ad832441b))
* **worker:** refuse a nested git repository before any call spawns into it (BP-803) ([2dd8265](https://github.com/rafalpodles/board-planner/commit/2dd82658ba706a5a678619563d3b46475eba41ad))
* **worker:** refuse a nested git repository before any call spawns into it (BP-803) ([#489](https://github.com/rafalpodles/board-planner/issues/489)) ([c9f635c](https://github.com/rafalpodles/board-planner/commit/c9f635c0980fdc9e7eb441c6bd925a3ad832441b))
* **worker:** refuse Docker, tmux, screen and watchman sockets and launchctl inside the sandbox (BP-810) ([0834225](https://github.com/rafalpodles/board-planner/commit/08342252c8b2d4788bd827d7ecce273244fe3d52))
* **worker:** refuse Docker, tmux, screen and watchman sockets and launchctl inside the sandbox (BP-810) ([eb59cc1](https://github.com/rafalpodles/board-planner/commit/eb59cc1b69f61ddf73fd302b3857ee15f3acdf25))
* **worker:** refuse Docker, tmux, screen and watchman sockets and launchctl inside the sandbox (BP-810) ([#494](https://github.com/rafalpodles/board-planner/issues/494)) ([0834225](https://github.com/rafalpodles/board-planner/commit/08342252c8b2d4788bd827d7ecce273244fe3d52))
* **worker:** refuse files hidden from git by a rule the repository does not own (BP-640) ([c9b2fc2](https://github.com/rafalpodles/board-planner/commit/c9b2fc25f42f24e049df8bda08f3426e9967df78))
* **worker:** refuse the services that launch an app from inside the sandbox (BP-807) ([7d7b102](https://github.com/rafalpodles/board-planner/commit/7d7b1026b47b6dc3fa9148cd18506c3ad9d8d25e))
* **worker:** refuse the services that launch an app from inside the sandbox (BP-807) ([#491](https://github.com/rafalpodles/board-planner/issues/491)) ([7d7b102](https://github.com/rafalpodles/board-planner/commit/7d7b1026b47b6dc3fa9148cd18506c3ad9d8d25e))
* **worker:** retry a failed startup reap and never run a quarantined reaper (BP-796) ([5257a6b](https://github.com/rafalpodles/board-planner/commit/5257a6bd9395793ef9205993d9604bc2f12f682f))
* **worker:** run jest without watchman inside the sandbox (BP-813) ([ab28cc4](https://github.com/rafalpodles/board-planner/commit/ab28cc40efba54657628e2fc6b2e9c65bc10d677))
* **worker:** say a restart also discards a kept worktree (BP-801 review) ([d6008af](https://github.com/rafalpodles/board-planner/commit/d6008af41db52244082625c45f8b2cce3e465034))
* **worker:** say a tampered run's kept worktree is discarded by the next attempt, and pin its removal (BP-801) ([c646fa1](https://github.com/rafalpodles/board-planner/commit/c646fa1037ff02462c86f4554069cf25188d38bd))
* **worker:** trust an approved quarantine and a sealed app's reaper (BP-796) ([7d4795d](https://github.com/rafalpodles/board-planner/commit/7d4795df83fd0f1a5d3e6ac11d4eef9e764d04f7))
* **worker:** turn core.ignoreStat off for the agent and the gates too (BP-794 review) ([2c79143](https://github.com/rafalpodles/board-planner/commit/2c79143e64a774b7541b6253cb68ded325b88487))
* **worker:** unlock a worktree whose discard rename is refused (BP-804) ([bc94100](https://github.com/rafalpodles/board-planner/commit/bc94100b5810f44e4eec0e2b9675dba161580668))
* **worker:** unregister only this task's worktrees, and discard past uchg (BP-804 review) ([0deda0c](https://github.com/rafalpodles/board-planner/commit/0deda0cfc58fe2087502da535f700dae5417c005))

## [1.1.2](https://github.com/rafalpodles/board-planner/compare/v1.1.1...v1.1.2) (2026-09-22)


### Bug Fixes

* a machine that refuses its checkout is not live for the board, and says why (BP-777) ([4457877](https://github.com/rafalpodles/board-planner/commit/4457877824373ef1775d7edda12309a705a7cd3b))
* a shadowed plain cookie cannot cancel or take over a prefixed session (BP-773); narrow the faked-heading filter (BP-780) ([4ea359e](https://github.com/rafalpodles/board-planner/commit/4ea359e8b47fc7192038eddc4d473cd469e36fb4))
* compose derives the session cookie's security from the instance's origins (BP-773) ([505f734](https://github.com/rafalpodles/board-planner/commit/505f734dc55ebf5b577478f67889dcf3615cea4e))
* logout revokes every session the jar carries, and a revoked prefixed cookie no longer hides a live plain one (BP-773) ([37be711](https://github.com/rafalpodles/board-planner/commit/37be711fbd0ef7a2160579c0224e1184a29e77be))
* **menubar:** find the worker's socket where a deep state dir moves it (BP-778) ([f8cd57d](https://github.com/rafalpodles/board-planner/commit/f8cd57db822285b6643df28e9d6e8974687f5203))
* **menubar:** keep a hand-set commit identity when the same account is re-picked (BP-779) ([ebc6f4b](https://github.com/rafalpodles/board-planner/commit/ebc6f4b54d90f79d70453c10f1aa957a5e0b8b8a))
* **menubar:** refuse a control socket answered by another user's process (BP-778) ([975c3b1](https://github.com/rafalpodles/board-planner/commit/975c3b11d7604fede353881d1d80a97a7fa71e1d))
* **menubar:** refuse a relocated socket whose directory is not private; one socket path for every spelling of the state dir (BP-778) ([78b2af7](https://github.com/rafalpodles/board-planner/commit/78b2af7dbd402a01ded62c52969c50bf49926cbd))
* npm start listens on the PORT set in .env (BP-775) ([33e8e18](https://github.com/rafalpodles/board-planner/commit/33e8e18df2848762ee56792bf1dd977a33a85518))
* release, worker and self-hosting fixes (BP-773, BP-777, BP-779, BP-780, BP-776, BP-778, BP-775, BP-768, BP-772, BP-774) ([a7a5004](https://github.com/rafalpodles/board-planner/commit/a7a50042fff6947679fc004dfad77cf36ff32d28))
* the Workers list says a refused checkout as a sentence (BP-777) ([1067d28](https://github.com/rafalpodles/board-planner/commit/1067d28386b737d434c71dc5fa5ad0bc72907750))
* under auto, a sign-in over https gets the secure cookie; 1 refuses an https PUBLIC_ORIGIN (BP-773) ([bb4a09c](https://github.com/rafalpodles/board-planner/commit/bb4a09c7977a12a26ee378e48105210bce75aecc))
* warn once when X-Forwarded-For arrives while TRUSTED_PROXY_HOPS is 0 (BP-774) ([3ec15cf](https://github.com/rafalpodles/board-planner/commit/3ec15cfbe0ac9a93be53044c2074c95fafa3570e))
* **worker:** commit as the pinned GitHub account and name it in preflight (BP-779) ([cf894b0](https://github.com/rafalpodles/board-planner/commit/cf894b034a28a6ac7c4adede624cd18db1198893))
* **worker:** keep the control socket under the 104-byte limit for a deep state dir (BP-778) ([ce0c5e2](https://github.com/rafalpodles/board-planner/commit/ce0c5e2dcb98e4bb2c9e8f8dea96514cecca2c5d))
* **worker:** list only checks that saw the delivered code, keep the agent out of the worker's section, promise checks only when composed (BP-780) ([331fa25](https://github.com/rafalpodles/board-planner/commit/331fa25350d80bb2ddc04d2efd1874def5abca57))
* **worker:** list the checks a run passed on its pull request (BP-780) ([4aabd3e](https://github.com/rafalpodles/board-planner/commit/4aabd3e799379153ae58504d46b1dd04b7b7fdc9))
* **worker:** preflight warns rather than fails a machine with no git identity, names a missing token, and refuses CR and NUL in a set identity (BP-779) ([3a70aba](https://github.com/rafalpodles/board-planner/commit/3a70aba4568ae41eebdca4033d9d74ba399748e9))
* **worker:** re-read repos.json even when the server refuses the state GET (BP-776) ([fae1bdf](https://github.com/rafalpodles/board-planner/commit/fae1bdf5c46c8fba9f878bac5a70c24161b9c77e))
* **worker:** read the step at its own position, and strip every heading shape a summary could fake (BP-780) ([aea1a41](https://github.com/rafalpodles/board-planner/commit/aea1a41c52b5c21d90db41b6f544f86c03a0cf0d))
* **worker:** report the release the worker was built from (BP-768) ([c74f796](https://github.com/rafalpodles/board-planner/commit/c74f796f2517fa886c0e00d67b98f1eb8f6a8c35))

## [1.1.1](https://github.com/rafalpodles/board-planner/compare/v1.1.0...v1.1.1) (2026-09-22)


### Bug Fixes

* **ci:** pass secrets to the called release workflow, so a release-please release can sign ([4a326bf](https://github.com/rafalpodles/board-planner/commit/4a326bf986b60f6b4c270661b1f912b896386834))
* **ci:** pass secrets to the called release workflow, so a release-please release can sign (BP-767) ([829e162](https://github.com/rafalpodles/board-planner/commit/829e1629f248d6ddf862a92dcfaacdf632e60e76))

## [1.1.0](https://github.com/rafalpodles/board-planner/compare/v1.0.1...v1.1.0) (2026-09-22)


### Features

* publish a multi-arch Docker image to GHCR on every release (BP-766) ([3c2d1c6](https://github.com/rafalpodles/board-planner/commit/3c2d1c656c18bdbdfe91589fa67c2b2a5ba2b6ca))


### Bug Fixes

* a suggestion list keeps its selection when its data refreshes ([1cbb555](https://github.com/rafalpodles/board-planner/commit/1cbb555b481f0747e32038d441cda810b457781e))
* build links from the runtime origin, not a build-time NEXT_PUBLIC_APP_URL (BP-766) ([97f078a](https://github.com/rafalpodles/board-planner/commit/97f078a3d073eff9f10d81351b4a91d3a1bd727c))
* compose passes .env through, Enrol dialog drops CP_API_TOKEN (BP-769) ([db93c0d](https://github.com/rafalpodles/board-planner/commit/db93c0de6d2e3dbdaf43d35779c6825cdfd182a0))
* compose still honours NEXT_PUBLIC_APP_URL as PUBLIC_ORIGIN; document upgrading and clone builds (BP-766 review) ([68414c5](https://github.com/rafalpodles/board-planner/commit/68414c5992f87523bc6d26a5c98c5521a2289ac9))
* keep the selected suggestion by id, and keep a dismissed list shut ([1004cfd](https://github.com/rafalpodles/board-planner/commit/1004cfd4593afdf5b5685bb6ff52123547f55326))
* log a worker enrolment refused for want of PUBLIC_ORIGIN (BP-766 review) ([ada9f1a](https://github.com/rafalpodles/board-planner/commit/ada9f1a9d4788e4933a0c34d8312c7f20b15cabe))
* pass every .env variable through docker compose (BP-769) ([3d2cf51](https://github.com/rafalpodles/board-planner/commit/3d2cf513cd85b793209f4f6c51efd14cbbcf5136))
* the Enrol dialog no longer asks for CP_API_TOKEN (BP-769) ([5b8e143](https://github.com/rafalpodles/board-planner/commit/5b8e14377855c5b13cb6b21be6cbcfbb5fab40bd))
* the Enrol dialog says to chmod 600 the token file (BP-769) ([4377219](https://github.com/rafalpodles/board-planner/commit/437721944c4e05b914b25a2fa2339bffb7b29772))
* **worker:** an unreadable enrolment token file only matters before registration (BP-769) ([1a943f2](https://github.com/rafalpodles/board-planner/commit/1a943f2ef5040961184146e3a96be7599d59e618))
* **worker:** surface why an enrolment token file cannot be read (BP-769) ([4257614](https://github.com/rafalpodles/board-planner/commit/4257614c92c494a971b65d7a7a31cc9b4bd4aae7))
