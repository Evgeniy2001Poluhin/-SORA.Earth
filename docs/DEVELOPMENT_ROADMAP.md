# SORA.Earth development roadmap

**Status:** CURRENT — this is the only active plan in this repository
**Adopted:** 2026-08-16 · **Base:** `ff59610` · **Decisions:** repository owner

**План обновлён 29 декабря 2026 года** · [Карта №545](https://github.com/Evgeniy2001Poluhin/-SORA.Earth/pull/545) · [Сравнение и SHAP №546](https://github.com/Evgeniy2001Poluhin/-SORA.Earth/pull/546) · `7acdb8e7a`

**Карта стран.** Проверенная версия в main с [ВИЭ IEA за 2023 год](MAP_REFRESH_2026_12_29.md) сохраняет 32 оценки на 1 января 2027 года. На сайте 29 декабря в 11:02 UTC оставался октябрьский набор. Без обновления он потеряет все 32 оценки в начале года.

**Цель ближайшего выпуска** — специалист самостоятельно оценивает проект, находит источник показателя, объясняет ограничения модели, сравнивает два варианта и сверяет сохранённый вывод с PDF. Первую проверку удобства проводим на учебном примере. Для клиентских данных действуют отдельные условия доступа.

## Now

Сроки ниже — ориентиры для планирования. Дата истечения данных задана [правилами карты](../app/map_inputs.py). За техническую подготовку и тесты отвечает Codex. Решение о запуске пилота принимает владелец продукта.

| Priority | Task | Result |
|---|---|---|
| P0 | **Карта стран** · Проверена локально | Сверены [165 показателей](map-inputs-2026-12-29.csv) и [33 карточки](map-scores-2026-12-29.csv). У Новой Зеландии отсутствует индекс Джини. |
| P0 | **Выпуск карты** · CI пройден, публикация ожидается | Источник ВИЭ выбран. В карточках есть ссылки на графики IEA SDG 7.2.1, условия CC BY 4.0 и пояснение к производному индексу. Восстановить доступ, сверить резервную копию и версию стенда. После выпуска сверить хеши таблицы и манифеста, все 33 карточки и переходы к оценке. |
| P0 | **30–31 декабря · Смена года** · Откат проверен локально | [Монитор на Mac](../infra/map-alerts/README.md) запущен с интервалом шесть часов. 29 декабря в 03:53 UTC macOS приняла первое предупреждение о риске потери 32 оценок. Видимость баннера пока не подтверждена. При первой возможности после 1 января зафиксировать фактическое покрытие и хеши на сайте. |
| P0 | **Первая неделя января · Проверка формулы** · Подготовлено к ревью | [Контрольные пары](PROJECT_ESG_SENSITIVITY.md) проверяют бюджет, CO₂ и сроки. Вклад компонентов показан в сравнении и PDF. Осталось проверить с профильным специалистом экономическую интерпретацию и допустимость весов. |
| P1 | **До первой сессии · Закрытый стенд** · Нужна проверка версии | Оператор сверяет фактическую версию стенда, доступы, резервную копию и восстановление в изоляции. Прогоняет сохранение, историю, сравнение, оба PDF и проверку изоляции двух учётных записей. |

### Проверка перед публикацией

29 декабря в 04:11 UTC [API карты](https://sora-earth.online/api/v1/map/countries) вернул 32 оценки из 33. Ответ совпал с локальной версией от 18 октября. В проверке на 1 января этот набор сохраняет 98 действующих показателей и теряет все оценки. Обновление ИЧР без ВИЭ оставляет 131 показатель и по-прежнему ни одной оценки. В версии с данными IEA сохраняются 164 показателя и 32 оценки. В Новой Зеландии отсутствует индекс Джини.

Для выпуска сверить таблицу с [правилами проверки](../scripts/snapshot_map_sources.py), повторить [тесты смены года](../tests/test_map_iea_refresh.py) и проверить список и 33 карточки после обновления. В новом наборе ближайший срок истечения приходится на 1 января 2029 года в 00:00 UTC. Результаты моделирования хранятся отдельно от фактического покрытия сайта.

### Почему пересматриваем методику

В [формуле проекта](../app/main.py) экологический, социальный и экономический компоненты имеют веса 40%, 30% и 30%. На [карте стран](../app/api/map_data.py) третий компонент отражает управление. Эти индексы нельзя напрямую сравнивать. На экране и в PDF нужно показывать название методики, версию, единицы и вклад каждого компонента.

Контрольный пример для Германии, социальный эффект 7 из 10, срок 24 месяца. В каждой паре меняется только один ввод.

| Изменение | Остальные условия | Балл до → после | Что проверить |
|---|---|---|---|
| Бюджет от 50 000 до 150 000 долларов | 150 т CO₂ в год | 42,08 → 63,26 | Объяснить прирост на 21,18 балла при прежнем эффекте. Отделить порог балла от решения о расходах. |
| Сокращение CO₂ от 500 до 1 000 т в год | Бюджет 150 000 долларов | 80,20 → 80,20 | Показать порог насыщения и фактическую разницу в тоннах. |

Примеры закреплены в [тестах](../tests/test_project_esg_sensitivity.py). В новых расчётах порог бюджета объясняется как свойство формулы. Сохранённые оценки продолжают открываться со своей исходной методикой. Для следующей версии сравнить альтернативы на одинаковых проектах и согласовать веса и источники с профильным специалистом.

## Next

| Период и статус | Ответственный | Задача и критерий готовности |
|---|---|---|
| Декабрь · Проверено локально | Codex | [Источники расчёта проекта](PROJECT_ESG_SENSITIVITY.md). Для 27 стран в форме сверены 108 значений с предварительными PDF. Для 26 стран источник и год доли ВИЭ не подтверждены. Для Финляндии зафиксирован 2021 год. |
| Декабрь · Проверено локально | Codex | [ВИЭ в выработке электричества](PROJECT_ELECTRICITY_AUDIT_2026_12_29.md). Сверены 27 стран. При пробной замене на IRENA 2024 в 4 из 189 пар меняется категория риска. |
| Январь · Запланировано | Codex | Сверить расхождения по ЮАР, Афганистану, Аргентине и Албании до выпуска новой версии справочника. Сохранить историю и видимость смены источника при сравнении. Согласовать подписи в русской и английской версиях, вынести технический мониторинг из основного маршрута. |
| Январь · Нужна экспертная проверка | Владелец и ESG-специалист | Описать управление (Governance) отдельно от экономики. Для каждого критерия определить подтверждающий документ, правило оценки и обработку пропусков. Проверить, как изменение весов влияет на выбор варианта. |
| После проверки стенда · Ожидает участников | Владелец, оператор и наблюдатель | Провести [семь шагов пилота](pilot/README.md) с 3–5 специалистами. Зафиксировать время, подсказки, ошибки и решение о повторе, расширении или остановке. |
| До работы с частными проектами · Требует решения | Владелец данных и оператор | Утвердить разрешённые данные, доступ, хранение и [удаление](pilot/PILOT_DATA_EXIT.md). Подтвердить восстановление, отзыв доступа и совпадение сохранённых данных с отчётом. |
| После выбора целевого исхода · Исследование | Владелец, профильный эксперт и Codex | Первая гипотеза — ввод энергетического объекта к запланированной дате. Проверить EIA-860M, доступность признаков на дату плана и фактические исходы. Разделить проекты по идентификаторам и времени. Сравнить с простым прогнозом на отложенных данных по [протоколу проверки](pilot/RESULTS_AND_VALIDATION.md). |

**Приёмка пилота.** Минимум 80% начавших проходят расчёт, сохранение, историю и PDF без подсказок. Каждый объясняет границы модельной вероятности. Отдельно проверяем сравнение и сохранённое заключение. Потеря записи или доступ к чужому проекту немедленно останавливают раунд. Открытые блокирующие ошибки исключают расширение.

**Граница прогноза.** В выпуске №544 три общие оценки относятся к одному дню. Для временного ряда нужны ещё два разных дня наблюдений. Даже после достижения этого минимума точность прогноза успеха проекта требует отдельной проверки. Личные проекты и искусственные даты не пополняют общую историю.

## Later

После разбора пилота выбрать следующую задачу по измеренному затруднению специалиста.

| Приоритет | Когда брать | Проверяемый результат |
|---|---|---|
| P2 · Документы и локальный ИИ | Если много времени уходит на перенос данных | На разрешённых PDF и Excel проверить извлечение показателей через Ollama. Каждый ввод связан со страницей или ячейкой и требует подтверждения. Измерить ошибки и время ручной проверки. |
| P2 · Портфель и сценарии | Если нужно выбирать между несколькими проектами | Сравнивать эффект, бюджет, стоимость сокращения тонны CO₂ и риски при явно заданном горизонте. Сводный отчёт воспроизводит исходные варианты. |
| P2 · Карта и презентация | После восстановления источников | Проверить 2D и 3D на одной задаче. Оставить 2D доступным на слабых устройствах. Значения и статусы пропусков совпадают в обоих режимах. |
| P3 · Организации и интеграции | После подтверждения спроса и правил работы с данными | Определить роли, согласование, экспорт и одну требуемую интеграцию. Перед коммерческим запуском проверить разграничение организаций и стоимость сопровождения. |

## Immediate sequence

```
проверить свежесть и покрытие источников карты
→ подтвердить корректное поведение при смене года
→ проверить формулу и объяснения в интерфейсе и PDF
→ проверить закрытый стенд и провести согласованные сессии по docs/pilot/README.md
→ по результатам решить, что исправить, повторить или расширить
```

**Как ведём работу.** Для каждой задачи записать исходное состояние, изменение, результат теста, подтверждение и оставшийся риск. После проверки выбирать следующую задачу по влиянию на специалиста. При блокировке внешнего источника продолжать независимую работу по методике и интерфейсу.

**Что изменилось.** [№543](https://github.com/Evgeniy2001Poluhin/-SORA.Earth/pull/543) и [№544](https://github.com/Evgeniy2001Poluhin/-SORA.Earth/pull/544) прошли проверки и опубликованы на основном сайте. Прежняя ошибка загрузки образов снята с первого места. В приоритете срок действия данных и качество расчётов. Установку этих выпусков на закрытом стенде и результаты сессий со специалистами ещё предстоит подтвердить. Исследовательский цикл M3 остаётся на паузе.

---

## Why this document is singular

Five other roadmaps sit in this repository, and one of them — `ROADMAP.md` —
still announces itself as *Active development*. Three external reviews written
in July 2026 each opened with work that was already finished, and none of them
knew M2 had closed as a negative result. That is what several plans of equal
apparent authority produce: readers pick one, and plan against a project that no
longer exists.

Every superseded plan now carries a banner naming this file. They are kept, not
deleted — they record why decisions were made — but none of them is current.

`tests/test_development_roadmap_dates.py` enforces both halves of that: exactly
one document may declare itself current, and the dates below are recomputed from
the code's constants rather than trusted as prose.

## Definition of done for the project

SORA.Earth is ready when a specialist can follow any output back along the whole
chain:

```
source → observation → data snapshot → run_id → model
→ evaluation protocol → registry → promotion gate
→ active champion → forecast/decision → audit trail
```

Not when it shows many features.

## Scope

Carried forward from `ROADMAP_ENV_CRISIS_2026.md`, unchanged.

**Pilot geography.** The first version works on the existing map of Russian
regions. Not all BRICS countries at once — but the architecture must support
adding countries and regions without rewriting the models or the database.

**MVP hazards:** air pollution and extreme heat. After the MVP has confirmed
metrics: fire risk, drought, floods, and combined risks.

## Engineering principles

Also carried forward unchanged. They predate this roadmap and outlive it.

1. Audit before implementation.
2. Reuse existing architecture and conventions.
3. Do not break existing ESG endpoints.
4. Do not duplicate scheduler, database, metrics or MLOps services.
5. Use Alembic for every schema change.
6. Every new module requires unit and integration tests.
7. External API calls must use timeout, retry, cache and fallback.
8. No synthetic data may be written to production tables.
9. Synthetic data are allowed only in isolated tests and benchmarks.
10. All timestamps must be timezone-aware and stored in UTC.
11. Separate event time, publication time and ingestion time.
12. Do not use random train/test split for time-series evaluation.
13. Deep-learning models must not become champion based only on sample count.
14. Every model must beat a simple baseline.
15. Critical alerts require uncertainty and human review.
16. No deployment before tests and migration checks pass.
17. Never modify secrets or commit `.env`.
18. Make small, reviewable commits.
19. Update roadmap status after every completed task.
20. Report facts only; do not claim metrics that were not measured.

Principle 20 is why M2 closed as a negative result rather than reporting a
number, and why no forecast quality figure appears anywhere in this document.

## What this supersedes

Six plans existed in this repository, of equal apparent authority. All are now
marked historical and kept — they record why decisions were made — but none is
current.

| File | What it was | Disposition |
|---|---|---|
| `ROADMAP_ENV_CRISIS_2026.md` | Environmental Intelligence programme, phases 0–8 | Scope, principles and phase structure merged here; M1 sign-off lives in `docs/M1_DATA_TRUST_REPORT.md` |
| `ROADMAP.md` | Day 1–7 sprint to v0.2.0; declared itself *Active development* | Sprint completed; nothing outstanding |
| `ROADMAP_DEFENSE_v6.2.md` | Defence sprint, 27 May 2026, P0–P2 by day | Sprint completed |
| `ROADMAP_DEFENSE_v6.md` | Superseded by v6.2 before this document existed | Historical |
| `SORA_Earth_Roadmap.md` | v13, 15 April 2026; component status inventory | Every listed component reads ✅; superseded by the measured table below |

`sora_ai_copilot/ROADMAP.md` belongs to that module and is out of scope here.

## When this document expires

It must be revised, not quietly followed, if any of these becomes true:

- the §7 gate constants change (the guard test fails on purpose in that case);
- M3 is closed, whether positively or negatively;
- the retrain lifecycle contract in #199 is settled differently from phases 1–5;
- a phase's exit criterion is found to be unreachable, as happened to M2.

## ESG project assessment and closed pilot — 17 December 2026

> Historical installation record. All statements about the pilot image, backups
> and release blockers in this section refer to the December 17 review.
> See [Now](#now) for the current work and [Immediate sequence](#immediate-sequence)
> for the distinction between the public release and the isolated pilot.

SORA.Earth supports decisions about real projects. Specialists need to trace
inputs to their sources, understand assumptions, compare alternatives and
reopen the decision with its original evidence. The closed pilot tests that
workflow. Its training example is only for isolated rehearsal and usability
checks. Independent outcome validation remains a separate scientific task.

| Order | Work | Measured state | Next acceptance |
|---|---|---|---|
| Done | Isolated HTTPS pilot and five specialist accounts | Access recovered after the owner reported payment. All four pilot containers are running; backend/PostgreSQL/Redis healthy. Image `c7243893` matches the accepted PDF release. Anonymous pilot health returns401; production health200 | Preserve the isolated runtime and access scopes |
| Done locally | Cohesive calculations, category and analysis | Runtime candidate `9c73c829`. Category is preserved from the sample through evaluation, simulation and saved provenance; report and analysis use the submitted inputs. Nine existing browser cases and two added desktop/mobile checks passed on isolated synthetic PostgreSQL | Verify the exact release image before installation |
| Done | Saved inputs, methodology/source snapshot, linked variants and saved PDF | Implemented and installed in the pilot; originals are not recalculated or overwritten | Changes must retain ownership, provenance and report checks |
| Done — P0 recovered | Offsite backup freshness and VPS access | Existing persistent backup/export timers succeeded at boot. Mac pull passed at 15 December21:07UTC (16 December00:07MSK); latest encrypted copy `20261215T210338Z`, one latest copy verified among14 local completed directories. Recovery notification accepted; user receipt unconfirmed | Keep the daily export and30-minute pull; this check does not claim decryption or a new restore |
| Done | Model identity and UTC history filtering | [PR534](https://github.com/Evgeniy2001Poluhin/-SORA.Earth/pull/534) and [PR537](https://github.com/Evgeniy2001Poluhin/-SORA.Earth/pull/537); accepted installed baseline `f7af0543eab936a37f7b2dbf141265ff7530c37a`, exact CI all 11 jobs passed | Preserve the distinction between formula score, experimental probability and registry status |
| Done | Trustworthy side-by-side comparison | [PR538](https://github.com/Evgeniy2001Poluhin/-SORA.Earth/pull/538), installed UI `27e4ee2f2f2832671413040f433895b67fea659f`; exact CI all 11 jobs passed, mobile checks accepted | Preserve coherent pairs, revision-bound inputs, validation and explicit failures |
| Done | Saved PDF delivery follows the open card and session | [PR539](https://github.com/Evgeniy2001Poluhin/-SORA.Earth/pull/539) source `9d2a525f` passed all 11 CI jobs and was installed in the isolated pilot on 3 December, image `c7243893`; runtime preservation checks passed then | Signature guard is not full PDF authenticity validation; current running image matches the accepted installation |
| Done | Integrate the pilot stack into main | [PR540](https://github.com/Evgeniy2001Poluhin/-SORA.Earth/pull/540) merged by owner authorization as `8033cd123c5a53d53424428b3776f13aa188acc1`; 42 commits/100 files. Post-merge CI47204102017: all 11 jobs passed; secret-scan47204102667 passed | Source integration does not itself deploy production |
| Done locally — P1 | Specialist browser journey acceptance | Nine real-stack browser tests passed again on16December with desktop1280/mobile390. Correct control passed; wrong PDF, hidden extra save and empty saved-day response were rejected at the intended assertions. Independent narrow review found no remaining concrete issue; temporary services stopped | Preserve the stored original/variant, PDF content, no-write and access-isolation assertions |
| Done | Integrate the specialist browser checks and roadmap | [PR541](https://github.com/Evgeniy2001Poluhin/-SORA.Earth/pull/541) merged as `4d31c9e7fe07fb00a1f797dd23c80abe9d1fee3a`. All 11 PR jobs passed, including nine browser tests | Use the merged checks as the regression suite for the pilot |
| Release blocked | Saved comparison and conclusion PDF | The [candidate CI run](https://github.com/Evgeniy2001Poluhin/-SORA.Earth/actions/runs/49896886678) at `b490b4de` failed while pulling Docker Hub images. The pilot still had `c7243893` at last verification | Require all checks on the release source and verify the isolated pilot before using the comparison card |
| Done locally | [Compare recorded benchmarks](pilot/SAVED_EVALUATION_VARIANTS.md#reference-changes) | The comparison and one-page PDF identify changes in reference values, series and periods independently of project inputs. Both use the saved evidence, including when scores are unchanged | Verify the same pair on the approved pilot release before specialist use |
| Done locally | [Benchmark series in individual assessments](pilot/SAVED_EVALUATION_PROVENANCE.md) | Preview, saved detail and individual PDF use recorded series identifiers. A changed reference table cannot replace a captured identifier | Include the interface and PDF changes in a separately verified release. The staged release predates these changes |
| Done locally | [Round observations](pilot/README.md) | The comparison card includes the original PDF in step 4. The summary distinguishes technical rehearsals from specialists and separates the origin of project data | Record specialist observations only after an actual session |
| Owner decision before private projects | Data operator, retention and concrete cleanup targets | Cleanup tooling exists; no real participant cleanup was executed | Name the responsible operator and exact data/retention decision |
| Separate scientific track | Independent outcome definition and validation | Predictive validity remains unconfirmed | Reviewed scientific protocol and admissible independent data before training or quality claims |

On 16 December, the verified repository baseline became `4d31c9e7` after PR541
merged. That PR updates tests, CI and documentation. The application version
running in the isolated pilot is recorded below.
The current pilot image was rechecked after access recovered on16 December:
`c7243893` matches the accepted3December PDF installation. All four pilot
containers are running; backend, PostgreSQL and Redis are healthy. Anonymous
pilot health returns401 and production health200. The existing persistent
backup/export timers ran successfully at boot, and the existing Mac pull agent
received the fresh encrypted copy `20261215T210338Z`. No application deployment,
manual service restart, model training or participant data operation was needed.

The local backup report checks the latest encrypted copy only; decryption was
not checked. Real specialist sessions and supervisor/scientific acceptance
remain deferred. Earlier calendar/evidence sections below are not permission
to restart the closed M3 work or treat historical observations as fresh validation.

## Phases

The original engineering milestones and time estimates below are retained for
traceability. The active delivery sequence is at the top of this document.

| # | Phase | Horizon | Work | Exit criterion | Depends on |
|---|---|---|---|---|---|
| 0 | Lock governance | now | Adopt one roadmap; mark old plans historical; record base SHA, decision owner, expiry conditions | One current roadmap, guarded by tests against drift from code | — |
| 1 | Safe finalisation | 1–2 weeks | #199 Phase 0: finalise strictly by `run_id`/`log_id`; drop the "newest row" lookup; a new run always materialises the registration outcome | A competing run is provably unmodified; an ImportError does not become legacy; a finalisation error is visible | #199 review |
| 2 | Canonical run | 2–6 weeks | One `run_id`; split `training_status`, `registry_status`, `promotion_status`, `failure_reason`; remove double counting and false durations | One physical run counted once; statuses cannot contradict each other | Phase 1 |
| 3 | Model storage | 3–8 weeks | #191 with #199 items 4/6. **Settled 2026-08-16:** `models/` **is** the seed directory; `runtime/staged/<run_id>/` and `runtime/active/` live on a separate named volume. `models/seed/` was measured and rejected — 37 hardcoded references across 18 files for a change of name, while the separation already comes from `runtime/`. | Fresh clone starts; retrain does not dirty Git; losing runtime falls back to seed | settled |
| 4 | Real promotion | 1–2 months | Train the candidate in staged; run one gate; activate atomically only what passed; implement rollback | A refused model never serves traffic; rollback proven by deliberate breakage | Phases 2–3 |
| 5 | One orchestrator | 1–2 months | Route all seven paths through one retrain workflow; remove the weaker alternative gate in `app/api/infra.py` | No endpoint bypasses registry, CI bound, baseline and non-degradation | Phase 4 |
| 6 | Evaluation harness | 2–6 weeks, parallel | Naive, seasonal naive, moving average; rolling-origin; MAE, MASE, bias, interval coverage, bootstrap CI, worst region | One reproducible report over one snapshot; a baseline is mandatory | Canonical run |
| 7 | Data Trust | 1–3 months | Source register, data contracts, licensing, snapshots, point-in-time lineage, completeness/freshness/coverage | Every result ties to a source and a snapshot; gaps and revisions are visible | Can run in parallel |
| 8 | M3 accumulation | until the evidence dates | Watch daily Open-Meteo coverage; record dropped days and the actual earliest evidence date | 12 admissible windows with no hidden gaps | Calendar |
| 9 | Challenger models | after phase 6 | CatBoost/EBM for tabular data; LSTM shadow only; one split and one snapshot | Challenger compared to champion and baseline over identical windows | Evaluation harness |
| 10 | Crisis benchmark | after the data is defined | Event schema, severity, negatives, lead time, evidence chain; then the crisis engine and Redis events | Event-level recall/precision, false alarms and lead time measured | Expert labelling |
| 11 | Specialist workspace | 2–6 months | Case workflow, maps, evidence panel, provenance, escalation, audit trail, CSV/PDF/API | A specialist completes signal → verified decision | UX may start earlier |
| 12 | Copilot | after tools stabilise | Citation-first RAG, tool gateway, read-only operations, audit, prompt-injection controls | Citation precision ≥ 95%; unsupported claims ≤ 2%; every number comes from tools/API | Data lineage |
| 13 | Evidence pack | before the pilot | Model cards, dataset cards, evaluation reports, security/DR, restore drill, limitations, UAT sign-off | Pack tied to a release tag, Git SHA, snapshots and models | Earlier phases |
| 14 | Limited pilot | final | Human-in-the-loop pilot with KPIs declared in advance and rollback | Pilot report and a go/no-go decision made on measurements | Evidence pack |

The original schedule placed phases 1–2 before the first M3 evidence date.
Observations need a canonical run before they can be aggregated. The dates
alone do not establish that observations were collected.

## Research engineering queue — paused

The research queue below preserves the historical plan and gate constants.
The current map refresh, scoring review and pilot preparation are independent
of M3. Collection stays paused. Specialist sessions await an agreed round.

| Earlier priority | Task | Result |
|---|---|---|
| P0 | Measure the ambiguity window | The count of new rows without `registry_ok` is known |
| P2 | Specialist interviews and UX scenarios | The UAT protocol exists in advance |
| P2 | Data contracts and dataset snapshots | Data is fully reproducible |

Six rows stood here until 2026-09-21 describing work that was already done, and
this section is the first thing read to decide what to start. What each one is
now bound to, so that it cannot come back:

| Was listed | Done by | The tree shows it because |
|---|---|---|
| Finish the #199 review, #199 Phase 0, Phase 1 | issue closed 2026-09-19 | `app/promotion.py` defines `evaluate_promotion` and `gated_decision` |
| Design #191 together with staged/active | issue closed 2026-09-19 | `docker-compose.prod.yml` mounts `./models` read-only, `tests/test_seed_is_immutable.py` guards it |
| Build the baseline/evaluation harness | #356 | `scripts/evaluate_forecast.py`, `app/services/forecasting/report.py` |
| Watch M3 coverage | #350 | `app/scheduler.py` registers `auto_observation_coverage` |

`tests/test_the_roadmap_now_is_still_outstanding.py` asserts both directions:
listed-but-done fails, and done-but-reverted-and-unlisted fails too. It reads
the tree rather than GitHub, because a check that needs the network fails for
reasons that have nothing to do with the claim.

The P0 that remains is a measurement, not a build: `registry_ok` exists in
`app/promotion.py` and `app/registry_retry.py`, and what is not known is how
many rows were written before it did.

## What needs elapsed time

| Result | Not before | Condition |
|---|---|---|
| M3, horizon 7 | **2027-04-03** | 12 admissible windows, no day below 80% coverage |
| M3, horizon 30 | **2028-04-03** | the same, over 30-day windows |
| Any claim of beating a baseline | after the corresponding backtest | Rolling-origin, CI and regional slices |
| Crisis warning quality | after an event-labelled benchmark | Real events, negatives and lead time |
| Specialist assessment | after UAT | 5–10 specialists, 30–50 scenarios |

Both dates are `TRAINING_DAYS[h] + REQUIRED_WINDOWS × h` days from the M3 clock
start, with the constants in `app/services/forecasting/entry_conditions.py`.
They are recomputed from those constants by
`tests/test_development_roadmap_dates.py` rather than trusted as prose here: if
a constant moves and this document does not, the suite fails.

**The clock runs from 2026-10-11.** Amendment 1.4 of
`docs/M3_FORECAST_DECLARATION.md` voided the start that Amendment 1.2 had set at
2026-09-03, on 2026-10-12, when the production server was lost a second time
with the accumulated observations. It restarted the clock by measurement, at the
first day on the rebuilt deployment meeting the 80% coverage rule: 2026-10-10
covered 4 hours of 24 and fails, 2026-10-11 covered 24 of 24 at every one of the
21 points. Amendment 1.1 had voided the original clock on 2026-09-02, when the
production server was deleted for non-payment.

The two outages cost **20 days** and then **38 days** against the clocks they
voided. What those clocks implied is recorded in the amendments of the
declaration and deliberately not repeated here: a superseded date left beside a
live one in a plan is read as a plan, and `tests/test_development_roadmap_dates.py`
fails this document for naming any future date but the two above.

These two are not targets, and no effort brings them closer: they are the
earliest dates at which evidence could exist. **Every day below 80% coverage
moves them further out.**

## Deferred until a measured need exists

Kubernetes · Redis Cluster · PostgreSQL read replicas · Feature Store · a local
LLM for its own sake · new paid APIs without a specific question · new models
before the shared evaluation harness · the crisis Redis publish before an event
contract and a consumer · bulk refactoring of the training files without a map
of their callers.

The last two are corrections to an earlier draft of this roadmap, which had both
as immediate work. Publishing crisis events with no agreed contract creates an
interface nobody consented to, and merging `train_model.py` / `_v2` / `_backup`
without mapping callers is the mistake already made once on `_do_retrain`, where
seven call sites turned out to exist where one was assumed.

## Readiness criteria

| Area | Required outcome |
|---|---|
| Data | 100% of production results tie to source, timestamp and snapshot |
| MLOps | One run, one gate, staged activation, proven rollback |
| Forecasting | 12 windows, baseline, CI, interval coverage, worst-region report |
| Crisis | Event benchmark, false-alarm rate, lead time, evidence chain |
| Security | No unaccepted Critical/High; secrets and RBAC verified |
| Recovery | A restore drill confirms RPO ≤ 24 h and RTO ≤ 4 h |
| Copilot | Every number from tools; citations and unsupported claims measured |
| Product | A specialist can verify the origin of any value |
| Governance | High/Critical decisions are confirmed by a human |
| Release | Evidence pack tied to tag, Git SHA, models and data |

## Already true — do not re-plan

Each row cites what makes it true. July's reviews proposed all of these as
outstanding work.

| Claimed outstanding | Actual state | Evidence |
|---|---|---|
| raise AUC 0.70 → 0.80 | 0.80, and the 95% CI **lower bound** is what is tested | `app/model_quality.py` → `clears_threshold()` |
| refresh 24h → 6h | 6h; ingestion hourly | `app/scheduler.py` |
| EnvironmentalObservation schema | exists, five ingesters | `app/database.py` → `EnvironmentalObservation`; the count is `app/ingesters`, bound by `tests/test_the_ingester_count_is_counted.py` |
| SHA-256 password hashing | Argon2id | `app/passwords.py` → `_hash_password()` |
| no automated backups | encrypted, daily, locked | `scripts/backup_crypt.sh` |
| clean Alembic install fails | passes, guarded by its own CI job | `.github/workflows/ci.yml` |

`sha256` does still appear in `app/auth.py` — as HMAC token signing, which is
correct use, not a password hash.
