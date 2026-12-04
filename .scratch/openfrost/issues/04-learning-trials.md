# 04 Verify the integrated learning workflow

Status: complete for the installed Linux learning trials. Public platform
verification is tracked in [05](05-public-compatibility.md).

- [x] Run the installed preview through the full L2-L4 lifecycle with a loopback provider, including a second project and disabled versions.
- [x] Compare the same recurring tasks with learning enabled and disabled. Record correctness, time to verified result, repeated explanations and unnecessary tool steps. Distinguish fixture results from evidence about model quality.
- [x] Repeat core regression scenarios in both modes. Record the tested artifact, platform, terminal, measurements and remaining gates in the preview guide and progress records.

The eight scripted arms all saved the expected final answer. On the three
active-skill tasks, learning avoided one repeated explanation per task. The
disabled version stayed inactive and both modes needed one explanation.
Neither mode granted tools. Core and recovery passed in both modes.

The independent live DeepSeek-V4-Flash trial saved the correct fix on the first
turn for both enabled arms and after one explanation for both disabled arms,
with no wrong-project answer. The results cover two synthetic projects.

[Artifact, environment, measurements, and verification](../../../docs/openfrost-preview-verification.md#paired-learning-trials)

Source: [Testing decisions](../../../PRD.md#testing-decisions).
