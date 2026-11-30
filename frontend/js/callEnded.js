let callRecordingBlob = null;
let callRecordingURL = null;

const BACKEND_URL = "https://payment-collection-agent.onrender.com";

async function loadCallRecording(callId) {

    const audioElement = document.getElementById("callRecording");
    const playButton = document.getElementById("audioPlayBtn");
    const downloadButton = document.getElementById("audioDownloadBtn");

    if (!audioElement || !playButton || !downloadButton) {
        throw new Error("Recording UI elements not found.");
    }

    playButton.disabled = true;
    downloadButton.disabled = true;

    // Fetch WAV from Render
    const response = await fetch(
        `${BACKEND_URL}/api/recordings/${encodeURIComponent(callId)}`,
        {
            method: "GET",
            cache: "no-store"
        }
    );

    if (!response.ok) {

        const errorData = await response.json().catch(() => ({}));

        throw new Error(
            errorData.detail || "Unable to fetch call recording."
        );
    }

    // Receive WAV as a Blob
    const wavBlob = await response.blob();

    if (!wavBlob.size) {
        throw new Error("Received an empty recording.");
    }

    const contentType = (
        response.headers.get("content-type") || wavBlob.type
    ).toLowerCase();

    if (!contentType.includes("audio/wav")) {
        throw new Error("Invalid recording format received.");
    }

    callRecordingBlob = wavBlob;

    // Create browser-accessible URL
    callRecordingURL = URL.createObjectURL(wavBlob);

    audioElement.src = callRecordingURL;
    audioElement.load();

    playButton.disabled = false;
    downloadButton.disabled = false;

    console.log("Recording fetched successfully.");
    console.log("Recording format:", wavBlob.type);
    console.log("Recording size:", wavBlob.size, "bytes");

    // PLAY / PAUSE
    playButton.addEventListener("click", async () => {

        try {
            if (audioElement.paused) {
                await audioElement.play();
            } else {
                audioElement.pause();
            }
        } catch (error) {
            console.error("Audio playback failed:", error);
        }
    });

    // Update the play icon if using Font Awesome icons
    function updatePlayIcon() {
        const icon = playButton.querySelector("i");

        if (icon) {
            icon.classList.toggle("fa-play", audioElement.paused);
            icon.classList.toggle("fa-pause", !audioElement.paused);
        }

        playButton.setAttribute(
            "aria-label",
            audioElement.paused ? "Play recording" : "Pause recording"
        );
    }

    audioElement.addEventListener("play", updatePlayIcon);
    audioElement.addEventListener("pause", updatePlayIcon);
    audioElement.addEventListener("ended", updatePlayIcon);

    // DOWNLOAD
    downloadButton.addEventListener("click", () => {

        if (!callRecordingBlob) {
            console.error("Recording is not available.");
            return;
        }

        const link = document.createElement("a");

        link.href = callRecordingURL;
        link.download = `call-${callId}.wav`;

        document.body.appendChild(link);

        link.click();

        link.remove();

        console.log("Recording download initiated.");
    });
}

document.addEventListener("DOMContentLoaded", () => {
    const savedData = sessionStorage.getItem("endedCallData");

    if (!savedData) {
        console.warn("No call data found.");
        return;
    }

    const callData = JSON.parse(savedData);
    const customer = callData.customer;

    async function generateCallSummary() {
        try {
            const response = await fetch(
                `${BACKEND_URL}/api/generate-summary`,
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json"
                    },
                    body: JSON.stringify({
                        customer: callData.customer,
                        messages: callData.messages
                    })
                }
            );

            if (!response.ok) {
                throw new Error("Failed to generate call summary");
            }

            const data = await response.json();

            console.log("Generated Call Summary:", data.summary);

            const summaryList = document.getElementById("callSummary");

            summaryList.innerHTML = "";

            data.summary.summary.forEach(point => {
                const li = document.createElement("li");
                li.textContent = point;
                summaryList.appendChild(li);
            });

            const nextStepText = document.querySelector(
                ".next-step-content strong"
            );

            nextStepText.textContent = `Next step: ${data.summary.next_step}`;

        } catch (error) {
            console.error("Summary error:", error);
        }
    }

    generateCallSummary();

    // Fetch the call recording from Render
    loadCallRecording(callData.callId).catch(error => {
        console.error("Unable to load call recording:", error);
    });

    if (customer) {
        document.getElementById("customerName").textContent =
            customer.name;

        document.getElementById("customerId").textContent =
            `${customer.id} · ${customer.product}`;

        document.getElementById("customerOutstanding").textContent =
            "₹" + Number(customer.outstanding).toLocaleString("en-IN");

        document.getElementById("customerOverdue").textContent =
            "₹" + Number(customer.overdue_amt).toLocaleString("en-IN");

        document.getElementById("customerBreadcrumb").textContent =
            customer.name;

        const initials = customer.name
            .trim()
            .split(/\s+/)
            .slice(0, 2)
            .map(part => part[0].toUpperCase())
            .join("");

        document.getElementById("customerAvatar").textContent = initials;
    }

    // Call duration
    const minutes = Math.floor(callData.duration / 60);
    const seconds = callData.duration % 60;

    document.getElementById("callDuration").textContent =
        `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
    document.getElementById("audioTotalTime").textContent =
        `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
    // Conversation transcript
    const transcriptContainer =
        document.getElementById("endedTranscript");

    transcriptContainer.innerHTML = "";

    callData.messages.forEach(message => {
        const messageElement = document.createElement("div");
        messageElement.className = "ended-transcript-message";

        const header = document.createElement("div");
        header.className = "ended-message-customer";

        const role = document.createElement("strong");
        role.textContent =
            message.role === "agent" ? "Agent" : (customer?.name || "Customer");

        const timestamp = document.createElement("span");
        timestamp.className = "message-time";

        const messageMinutes = Math.floor(message.time / 60);
        const messageSeconds = message.time % 60;

        timestamp.textContent =
            `${String(messageMinutes).padStart(2, "0")}:${String(messageSeconds).padStart(2, "0")}`;

        const text = document.createElement("p");
        text.textContent = message.text;

        header.append(role, timestamp);
        messageElement.append(header, text);
        transcriptContainer.appendChild(messageElement);
    });

    // Message count
    document.getElementById("callMessageCount").textContent =
        `${callData.messages.length} messages · Hindi`;

    // Fetch actual call performance KPIs
    async function loadCallPerformance() {
        try {
            const response = await fetch(
                `https://payment-collection-agent.onrender.com/api/kpi/${callData.callId}`
            );

            if (!response.ok) {
                throw new Error("Unable to fetch call KPIs");
            }

            const data = await response.json();

            // Display individual latency values
            document.getElementById("sttLatency").textContent =
                data.stt_avg !== null
                    ? `${data.stt_avg.toFixed(2)} s`
                    : "N/A";

            document.getElementById("llmLatency").textContent =
                data.llm_avg !== null
                    ? `${data.llm_avg.toFixed(2)} s`
                    : "N/A";

            document.getElementById("ttsLatency").textContent =
                data.tts_avg !== null
                    ? `${data.tts_avg.toFixed(2)} s`
                    : "N/A";

            // Average total response time
            if (
                data.stt_avg !== null &&
                data.llm_avg !== null &&
                data.tts_avg !== null
            ) {
                const total =
                    data.stt_avg + data.llm_avg + data.tts_avg;

                document.getElementById("averageResponseTime").innerHTML =
                    `${total.toFixed(2)}<small>s</small>`;
                // Dynamically distribute the colored segments
                const latencySegments = [
                    { selector: ".latency-stt", value : data.stt_avg },
                    { selector: ".latency-llm", value: data.llm_avg },
                    { selector: ".latency-tts", value: data.tts_avg }
                ];

                latencySegments.forEach(segment => {

                    const percentage = total > 0
                        ? (Number(segment.value) / total) * 100
                        : 0;

                    const bar = document.querySelector(
                        `.latency-bar ${segment.selector}`
                    );

                    if (!bar) {
                        console.error("Bar not found:", segment.selector);
                        return;
                    }

                    bar.style.setProperty(
                        "flex",
                        `0 0 ${percentage}%`,
                        "important"
                    );

                    bar.style.setProperty(
                        "width",
                        `${percentage}%`,
                        "important"
                    );

                    console.log(
                        segment.selector,
                        percentage.toFixed(2) + "%",
                        "Applied:",
                        bar.style.flex
                    );
                });
                const highestLatency = Math.max(
                    data.stt_avg,
                    data.llm_avg,
                    data.tts_avg
                );

                const performanceNote = document.getElementById("performanceNote");

                if (highestLatency === data.stt_avg) {
                    performanceNote.textContent =
                        "Speech recognition took longer than the other stages. Background noise or unclear speech may have affected transcription time.";
                }
                else if (highestLatency === data.llm_avg) {
                    performanceNote.textContent =
                        "Response generation took longer than the other stages. The language model needed additional time to process the conversation and generate a reply.";
                }
                else {
                    performanceNote.textContent =
                        "Voice generation took longer than the other stages. Audio synthesis contributed significantly to the agent's response time.";
                }
            }
            

        } catch (error) {
            console.error("KPI loading error:", error);
        }
    }

    loadCallPerformance();

    // =====================================
    // 1. NAVIGATION BUTTONS
    // =====================================

    const currentCustomerId = customer?.id;
    // Update the next customer button name
    async function updateNextCustomerLabel() {
        const nextBtn = document.getElementById("nextCustomerBtn");

        try {
            const response = await fetch(
                "https://payment-collection-agent.onrender.com/api/customers"
            );

            if (!response.ok) {
                throw new Error("Failed to fetch customers");
            }

            const data = await response.json();
            const customers = Array.isArray(data) ? data : data.customers;

            const currentIndex = customers.findIndex(
                item => String(item.id) === String(currentCustomerId)
            );

            const nextCustomer = customers[currentIndex + 1];

            if (nextCustomer) {
                nextBtn.innerHTML = `
                    Call next: ${nextCustomer.name}
                    <i class="fa-solid fa-arrow-right"></i>
                `;
            } else {
                nextBtn.innerHTML = "No more customers";
                nextBtn.disabled = true;
            }

        } catch (error) {
            console.error("Next customer label error:", error);
            nextBtn.textContent = "Unable to load next customer";
        }
    }

    updateNextCustomerLabel();

    function openCustomerCall(customerId) {
        if (!customerId) {
            alert("Customer ID is missing.");
            return;
        }

        window.location.href =
            `/agent.html?cust_id=${encodeURIComponent(customerId)}`;
    }

    // Call again
    document.getElementById("callAgainBtn").addEventListener("click", () => {
        openCustomerCall(currentCustomerId);
    });

    // Back to test scripts
    document.getElementById("backToScriptsBtn").addEventListener("click", () => {
        openCustomerCall(currentCustomerId);
    });

    // Call next
    document.getElementById("nextCustomerBtn").addEventListener("click", async () => {
        try {
            const response = await fetch(
                "https://payment-collection-agent.onrender.com/api/customers"
            );

            if (!response.ok) {
                throw new Error("Could not load customers.");
            }

            const data = await response.json();
            const customers = Array.isArray(data) ? data : data.customers;

            const currentIndex = customers.findIndex(
                item => String(item.id) === String(currentCustomerId)
            );

            if (currentIndex === -1 || currentIndex === customers.length - 1) {
                alert("There are no more customers in the list.");
                return;
            }

            const nextCustomer = customers[currentIndex + 1];

            openCustomerCall(nextCustomer.id);

        } catch (error) {
            console.error("Next customer error:", error);
            alert("Unable to load the next customer.");
        }
    });


    // =====================================
    // 2. TRANSCRIPT BUTTONS
    // =====================================

    const transcriptMessages = [
        ...document.querySelectorAll(".ended-transcript-message")
    ];

    const showTranscriptBtn =
        document.getElementById("showFullTranscriptBtn");

    let transcriptExpanded = false;

    // Initially show only the first 4 messages
    transcriptMessages.forEach((message, index) => {
        if (index >= 4) {
            message.style.display = "none";
        }
    });

    if (transcriptMessages.length <= 4) {
        showTranscriptBtn.style.display = "none";
    }

    showTranscriptBtn.addEventListener("click", () => {
        transcriptExpanded = !transcriptExpanded;

        transcriptMessages.forEach((message, index) => {
            if (index >= 4) {
                message.style.display =
                    transcriptExpanded ? "block" : "none";
            }
        });

        showTranscriptBtn.textContent = transcriptExpanded
            ? "Show less"
            : `Show full transcript (${transcriptMessages.length} messages)`;
    });


    // Download transcript
    document.getElementById("downloadFullTranscriptBtn")
        .addEventListener("click", () => {

            const transcriptText = transcriptMessages.map(message => {
                const role = message.querySelector("strong")?.textContent || "";
                const time = message.querySelector(".message-time")?.textContent || "";
                const content = message.querySelector("p")?.textContent || "";

                return `[${time}] ${role}: ${content}`;
            }).join("\n\n");

            const file = new Blob(
                [transcriptText],
                { type: "text/plain;charset=utf-8" }
            );

            const url = URL.createObjectURL(file);

            const link = document.createElement("a");
            link.href = url;
            link.download = `transcript-${currentCustomerId || "call"}.txt`;
            link.click();

            URL.revokeObjectURL(url);
        });

});
