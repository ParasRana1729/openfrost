const content = document.getElementById("demo-content");
const steps = document.getElementById("steps");
const controls = document.getElementById("demo-controls");
const advance = document.getElementById("advance");
const advanceLabel = advance.querySelector("span");
const alternative = document.getElementById("alternative");
const installLink = document.getElementById("demo-install");
const inputScreen = content.innerHTML;
const video = document.querySelector(".film video");
const cover = document.querySelector(".cover");
const chapters = document.querySelector(".chapters");
const playbackError = document.querySelector(".playback-error");
const chapterButtons = Array.from(chapters.querySelectorAll("button"));
let pendingChapter;

video.addEventListener("loadedmetadata", () => {
  if (pendingChapter !== undefined) {
    video.currentTime = pendingChapter;
    pendingChapter = undefined;
  }
});

function playRecording(start) {
  cover.hidden = true;
  video.controls = true;
  playbackError.hidden = true;
  if (start !== undefined) {
    if (video.readyState === HTMLMediaElement.HAVE_NOTHING) pendingChapter = start;
    else video.currentTime = start;
  }
  video.play().catch(error => {
    if (error.name !== "AbortError") playbackError.hidden = false;
  });
}

document.querySelector(".watch").addEventListener("click", event => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  playRecording();
  video.focus({ preventScroll: true });
  document.getElementById("watch-demo").scrollIntoView({ block: "center" });
});
cover.addEventListener("click", () => {
  playRecording();
  video.focus({ preventScroll: true });
});
for (const button of chapterButtons) {
  button.addEventListener("click", () => playRecording(Number(button.dataset.time)));
}
video.addEventListener("timeupdate", () => {
  const current = chapterButtons.findLast(button => video.currentTime >= Number(button.dataset.time));
  for (const button of chapterButtons) {
    if (button === current) button.setAttribute("aria-current", "true");
    else button.removeAttribute("aria-current");
  }
});
video.addEventListener("playing", () => { playbackError.hidden = true; });
video.controls = false;
cover.hidden = false;
chapters.hidden = false;

const reports = [
  {
    title: "Cache eviction latency",
    excerpt: "p95 read latency increased from 12 ms to 48 ms at 256 entries.",
    feedback:
      "You quantified the slowdown. Repeat the benchmark at 512 entries with the same workload so the two runs can be compared.",
  },
  {
    title: "Lock contention",
    excerpt: "Mutex wait accounted for 61% of stall time across 8 threads.",
    feedback: "Use the eight-thread run as the baseline when you test the proposed 16-shard partition.",
  },
  {
    title: "Page fault recovery",
    excerpt: "Cold-start replay skipped 2 torn records with zero lost checkpoints.",
    feedback:
      "Exercise both sides of the commit boundary with fault injection and check that the same checkpoints survive.",
  },
];

let selected = reports.map((_, index) => index);
let placement = "priority";
let queueView = "placement";
let feedbackView = null;
let activeStep = 1;

function questionPosition() {
  return placement === "priority" ? 1 : selected.length;
}

function updateAvailability() {
  const count = selected.length;
  advance.disabled = count === 0;
  const note = content.querySelector(".selection-note");
  if (note) note.textContent = count ? "" : "Select at least one report to start the review.";
  const reportCount = ["", "one lab report", "two lab reports", "three lab reports"][count];
  document.getElementById("demo-scenario").textContent = count
    ? `Join a review of ${reportCount}. Queue a student’s deadline question, then close and reopen the terminal.`
    : "Choose the reports for your sample review.";
  steps.querySelector('[data-step="1"]').disabled = !count || !queueView;
  steps.querySelector('[data-step="2"]').disabled = !feedbackView;
}

function queueMarkup(completed, questionAfter, questionStatus) {
  const rows = selected.map((id, index) => {
    let state = "Waiting";
    if (index < completed) state = "Saved";
    if (index === completed) state = "Running";
    return `<li><span>${reports[id].title}</span><small class="state-${state.toLowerCase()}">${state}</small></li>`;
  });
  rows.splice(questionAfter, 0,
    `<li class="question"><span>Deadline question</span><small>${questionStatus}</small></li>`,
  );
  return `<ol class="queue" aria-label="Job queue in dispatch order">${rows.join("")}</ol>`;
}

// Touch browsers can defer :active while deciding whether a tap is a scroll.
for (const type of ["pointerdown", "pointerup", "pointercancel"]) {
  content.addEventListener(type, (event) => {
    if (!event.isPrimary || event.pointerType === "mouse") return;
    event.target.closest(".placement-track label")?.classList.toggle("pressed", type === "pointerdown");
  });
}

content.addEventListener("change", (event) => {
  if (event.target.name === "placement") {
    placement = event.target.value;
    const queue = content.querySelector(".queue");
    const question = queue.querySelector(".question");
    const rows = Array.from(queue.children);
    const tops = rows.map(row => row.offsetTop);
    if (placement === "priority") queue.firstElementChild.after(question);
    else queue.append(question);
    advanceLabel.textContent = placement === "priority" ? "Ask with priority" : "Ask in queue";
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
      rows.forEach((row, index) => {
        const offset = tops[index] - row.offsetTop;
        if (offset) row.animate([{ transform: `translateY(${offset}px)` }, { transform: "none" }],
          { duration: 260, easing: "cubic-bezier(.2,.85,.24,1)" });
      });
    }
    return;
  }
  selected = Array.from(content.querySelectorAll("#reports input:checked"), input => Number(input.value));
  updateAvailability();
});

function show(view, focus = true) {
  const position = questionPosition();
  const earlyAnswer = position < selected.length;
  const single = selected.length === 1;
  const answer = '<div class="query"><code>Answer from schedule.md</code><p>Lab 4 is due December 8 at 23:59 UTC.</p></div>';
  let step = 1;
  let primary;
  let secondary;
  switch (view) {
    case "inputs": {
      step = 0;
      const locked = queueView !== null && queueView !== "placement";
      content.innerHTML = inputScreen;
      content.querySelector("fieldset").disabled = locked;
      for (const input of content.querySelectorAll("input")) {
        input.checked = selected.includes(Number(input.value));
      }
      if (locked) {
        content.querySelector("h3").textContent = "Reports in this job";
        primary = ["Return to job", queueView];
        secondary = ["Restart demo", "restart"];
      } else {
        primary = [queueView ? "Review these reports" : "Start review", "placement"];
      }
      break;
    }
    case "placement": {
      const choices = single
        ? '<p class="hint">One report is running. The question will follow it.</p>'
        : `<fieldset class="placement"><legend>When should Frost answer?</legend>
            <div class="placement-track">
              <label><input type="radio" name="placement" value="priority" ${placement === "priority" ? "checked" : ""}>After this report</label>
              <label><input type="radio" name="placement" value="queued" ${placement === "queued" ? "checked" : ""}>After all reports</label>
            </div>
          </fieldset>`;
      content.innerHTML = `<h3 tabindex="-1">What’s due tomorrow?</h3>
        <p class="source"><code>schedule.md</code> · 7 Dec 2026</p>
        ${choices}${queueMarkup(0, position, "Proposed")}`;
      primary = [single ? "Ask after the report" : earlyAnswer ? "Ask with priority" : "Ask in queue", "confirm"];
      break;
    }
    case "confirm":
      content.innerHTML = `<h3 tabindex="-1">Submit ${single ? "the" : earlyAnswer ? "priority" : "queued"} question?</h3>
        <p>The worker will read the schedule ${earlyAnswer || single ? "after the active report" : "after the full review"}.</p>
        ${queueMarkup(0, position, "Proposed")}
        <div class="query"><code>schedule.md</code><p>What’s due tomorrow?</p></div>
        <p class="hint">This browser demo uses sample answers. In the Linux terminal, you also check the model and provider endpoint before approving.</p>`;
      primary = ["Approve question", "submitted"];
      secondary = ["Go back", "placement"];
      break;
    case "submitted":
      content.innerHTML = earlyAnswer
        ? `<h3 tabindex="-1">Answered after the first report</h3>${queueMarkup(1, position, "Answered")}${answer}`
        : `<h3 tabindex="-1">Question queued</h3><p>The worker will answer after ${single ? "the report" : "the last report"}. You can close the terminal while it works.</p>${queueMarkup(0, position, "Queued")}`;
      primary = ["Close demo terminal", "detached"];
      break;
    case "detached":
      content.innerHTML = '<h3 tabindex="-1">Terminal closed</h3><p>The worker continues in the background. Reopen this job to inspect its checkpoint.</p>';
      primary = ["Reopen review", "reopened"];
      break;
    case "reopened":
    case "finished": {
      const finishing = earlyAnswer && view === "reopened";
      const completed = finishing ? selected.length - 1 : selected.length;
      const checkpoint = finishing
        ? `The earlier work is saved. The worker is finishing <strong>${reports[selected.at(-1)].title}</strong>.`
        : view === "finished" ? "All selected reports have feedback." : "The worker saved the feedback and answered the deadline question while the terminal was closed.";
      content.innerHTML = `<h3 tabindex="-1">${view === "finished" ? "Review complete" : "Review reopened"}</h3><p>${checkpoint}</p>
        ${queueMarkup(completed, position, "Answered")}${answer}`;
      // The alternative order is a preview. Exploring it leaves the submitted job intact.
      if (!single) {
        const otherPosition = earlyAnswer ? selected.length : 1;
        content.insertAdjacentHTML("beforeend", `<details class="comparison"><summary>Compare ${earlyAnswer ? "queued" : "priority"} order</summary>
          <p>With this placement, the answer would arrive after ${earlyAnswer ? "the last report" : "the first report"}.</p>
          ${queueMarkup(otherPosition, otherPosition, "Answered")}</details>`);
      }
      primary = [finishing ? "Finish and inspect draft" : feedbackView ? "View feedback" : "Inspect draft", feedbackView || "draft"];
      break;
    }
    case "draft":
      step = 2;
      content.innerHTML = `<h3 tabindex="-1">Inspect feedback.md</h3>
        <p>Review the draft against the rubric’s evidence criterion.</p>
        <div class="feedback">${selected.map((id, index) => `<details${index === 0 ? " open" : ""}><summary>${reports[id].title}</summary><blockquote>${reports[id].excerpt}</blockquote><p>${reports[id].feedback}</p></details>`).join("")}</div>`;
      primary = ["Approve and download", "download"];
      secondary = ["Keep draft private", "private"];
      break;
    case "saved":
    case "private":
      step = 2;
      content.innerHTML = view === "saved"
        ? '<h3 tabindex="-1">Feedback approved</h3><p>Your browser was asked to download feedback.md with the selected reviews.</p>'
        : '<h3 tabindex="-1">Draft kept private</h3><p>The sample feedback is still here for inspection. You can return to the draft and approve it later.</p>';
      primary = ["Restart demo", "restart"];
      secondary = ["Inspect draft", "draft"];
      break;
  }
  activeStep = step;
  if (step === 1) queueView = view;
  if (step === 2) {
    queueView = "finished";
    feedbackView = view;
  }
  for (const button of steps.querySelectorAll("button")) {
    if (Number(button.dataset.step) === step) button.setAttribute("aria-current", "step");
    else button.removeAttribute("aria-current");
  }
  [advanceLabel.textContent, advance.dataset.next] = primary;
  updateAvailability();
  if (secondary) [alternative.textContent, alternative.dataset.next] = secondary;
  alternative.hidden = !secondary;
  installLink.hidden = view !== "saved" && view !== "private";
  if (focus) {
    const heading = content.querySelector("h3");
    heading.focus({ preventScroll: true });
    const bounds = heading.getBoundingClientRect();
    if (bounds.top < 0 || bounds.bottom > innerHeight) {
      heading.scrollIntoView({ block: "nearest", behavior: "instant" });
    }
  }
}

controls.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  let next = button.dataset.next;
  if (next === "download") {
    const draft = selected
      .map((id) => `## ${reports[id].title}\n\n> ${reports[id].excerpt}\n\n${reports[id].feedback}`)
      .join("\n\n");
    const fileUrl = URL.createObjectURL(
      new Blob([`# CS 310 lab feedback\n\n${draft}\n`], { type: "text/markdown;charset=utf-8" }),
    );
    const link = document.createElement("a");
    link.href = fileUrl;
    link.download = "feedback.md";
    link.click();
    setTimeout(() => URL.revokeObjectURL(fileUrl), 1000);
    next = "saved";
  }
  if (next === "restart") {
    selected = reports.map((_, index) => index);
    placement = "priority";
    queueView = null;
    feedbackView = null;
    next = "inputs";
  }
  show(next);
});

for (const button of steps.querySelectorAll("button")) {
  button.addEventListener("click", () => {
    const step = Number(button.dataset.step);
    if (step !== activeStep) show(["inputs", queueView, feedbackView][step]);
  });
}
steps.hidden = false;
controls.hidden = false;
show("placement", false);

const copyInstall = document.getElementById("copy-install");
const installCommand = document.querySelector(".install-command code");
const copyStatus = copyInstall.querySelector("span");
let copyResetTimer;
copyInstall.hidden = false;
copyInstall.addEventListener("click", async () => {
  clearTimeout(copyResetTimer);
  try {
    await navigator.clipboard.writeText(installCommand.textContent);
    copyStatus.textContent = "Copied";
  } catch {
    const selection = getSelection();
    if (selection) {
      selection.selectAllChildren(installCommand);
      copyStatus.textContent = "Selected. Copy manually";
    } else {
      copyStatus.textContent = "Select and copy manually";
    }
  }
  copyResetTimer = setTimeout(() => { copyStatus.textContent = "Copy"; }, 3000);
});
