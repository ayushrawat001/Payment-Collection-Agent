let callRecordingBlob = null;
let callRecordingURL = null;

const BACKEND_URL = window.location.hostname === "localhost" ||
                    window.location.hostname === "127.0.0.1"
    ? "http://127.0.0.1:8000"
    : "https://payment-collection-agent-1.onrender.com";


async function loadCallRecording(callId) {

    const audioElement = document.getElementById("callRecording");
    const playButton = document.getElementById("audioPlayBtn");
    const downloadButton = document.getElementById("audioDownloadBtn");

    const currentTimeText = document.getElementById("audioCurrentTime");
    const totalTimeText = document.getElementById("audioTotalTime");
    const waveform = document.getElementById("audioWaveform");

    if (!audioElement || !playButton || !downloadButton || !waveform) {
        throw new Error("Recording UI elements not found.");
    }
    const waveformBars = waveform.querySelectorAll("span");
    
    playButton.disabled = true;
    downloadButton.disabled = true;

    // Convert seconds into MM:SS format
    function formatTime(seconds) {
        if (!Number.isFinite(seconds)) return "00:00";

        const minutes = Math.floor(seconds / 60);
        const remainingSeconds = Math.floor(seconds % 60);

        return `${String(minutes).padStart(2, "0")}:${String(remainingSeconds).padStart(2, "0")}`;
    }

    try {

        // FETCH RECORDING FROM RENDER
        const response = await fetch(
            `${BACKEND_URL}/api/recordings/${encodeURIComponent(callId)}`,
            {
                method: "GET",
                credentials: "include",
                cache: "no-store"
            }
        );

        if (!response.ok) {
            const errorData = await response.json().catch(() => ({}));
            throw new Error(
                errorData.detail || "Unable to fetch call recording."
            );
        }

        // RECEIVE WAV AS BLOB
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

        // CREATE AUDIO URL
        callRecordingURL = URL.createObjectURL(wavBlob);

        audioElement.src = callRecordingURL;
        audioElement.load();

        playButton.disabled = false;
        downloadButton.disabled = false;

        // LOAD ACTUAL AUDIO DURATION
        audioElement.addEventListener("loadedmetadata", () => {
            totalTimeText.textContent = formatTime(audioElement.duration);
        });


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


        // CHANGE PLAY ICON
        audioElement.addEventListener("play", () => {
            playButton.innerHTML = '<i class="fa-solid fa-pause"></i>';
        });

        audioElement.addEventListener("pause", () => {
            playButton.innerHTML = '<i class="fa-solid fa-play"></i>';
        });


        // UPDATE CURRENT TIME AND WAVEFORM
        audioElement.addEventListener("timeupdate", () => {

            const currentTime = audioElement.currentTime;
            const duration = audioElement.duration;

            currentTimeText.textContent = formatTime(currentTime);

            const progress = duration > 0 ? currentTime / duration : 0;

            const activeBars = Math.floor(
                progress * waveformBars.length
            );

            waveformBars.forEach((bar, index) => {
                bar.classList.toggle("active", index < activeBars);
            });
        });


        // CLICK WAVEFORM TO SEEK
        waveform.addEventListener("click", (event) => {

            if (!Number.isFinite(audioElement.duration)) return;

            const rect = waveform.getBoundingClientRect();

            const clickPosition = event.clientX - rect.left;

            const percentage = Math.max(
                0,
                Math.min(1, clickPosition / rect.width)
            );

            audioElement.currentTime =
                percentage * audioElement.duration;
        });


        // RESET WHEN AUDIO FINISHES
        audioElement.addEventListener("ended", () => {

            playButton.innerHTML = '<i class="fa-solid fa-play"></i>';

            audioElement.currentTime = 0;
        });


        // DOWNLOAD RECORDING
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

        });

    } catch (error) {

        playButton.disabled = true;
        downloadButton.disabled = true;

        throw error;
    }
}



document.addEventListener("DOMContentLoaded", async () => {

    // STEP 1: Check authentication
    const isAuthenticated = await window.checkAdminAuth();


    // STEP 2: Stop if authentication fails
    if (!isAuthenticated) {
        return;
    }

    const savedData = sessionStorage.getItem("endedCallData");

    if (!savedData) {
        console.warn("No call data found.");
        return;
    }

    const callData = JSON.parse(savedData);
    const customer = callData.customer;
    const callId = callData.callId;

    async function generateCallSummary() {

        try {
            const response = await fetch(
                `${BACKEND_URL}/api/generate-summary`,
                {
                    method: "POST",
                    credentials: "include",
                    headers: {
                        "Content-Type": "application/json"
                    },
                    body: JSON.stringify({
                        call_id: callData.callId,
                        customer: callData.customer,
                        messages: callData.messages
                    })
                }
            );
            
            if (!response.ok) {
                const errorData = await response.json();
                console.error("422 DETAILS:", JSON.stringify(errorData, null, 2));
                throw new Error("Failed to generate call summary");
            }

            const data = await response.json();
            const summaryData = typeof data.summary === "string"
                ? JSON.parse(data.summary)
                : data.summary;

            const summaryList = document.getElementById("callSummary");

            summaryList.innerHTML = "";

            summaryData.summary.forEach(point => {
                const li = document.createElement("li");
                li.textContent = point;
                summaryList.appendChild(li);
            });

            const nextStepText = document.querySelector(
                ".next-step-content strong"
            );

            nextStepText.textContent = `Next step: ${summaryData.next_step}`;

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
                `${BACKEND_URL}/api/kpi/${callData.callId}`,
                {
                    credentials: "include",
                }
            );

            if (!response.ok) {
                throw new Error("Unable to fetch call KPIs");
            }

            const data = await response.json();
            console.log("KPI API Response:", data);

            // STT KPIs
            document.getElementById("sttFirstPartial").textContent =
                data.stt.first_partial_avg !== null
                    ? `${data.stt.first_partial_avg.toFixed(2)} s`
                    : "N/A";

            document.getElementById("sttFinalization").textContent =
                data.stt.finalization_avg !== null
                    ? `${data.stt.finalization_avg.toFixed(2)} s`
                    : "N/A";

            document.getElementById("sttTotal").textContent =
                data.stt.total_avg !== null
                    ? `${data.stt.total_avg.toFixed(2)} s`
                    : "N/A";

            // LLM KPIs
            document.getElementById("llmTTFT").textContent =
                data.llm.ttft_avg !== null
                    ? `${data.llm.ttft_avg.toFixed(2)} s`
                    : "N/A";

            document.getElementById("llmTotal").textContent =
                data.llm.total_avg !== null
                    ? `${data.llm.total_avg.toFixed(2)} s`
                    : "N/A";

            // TTS KPIs
            document.getElementById("ttsFirstAudio").textContent =
                data.tts.first_audio_avg !== null
                    ? `${data.tts.first_audio_avg.toFixed(2)} s`
                    : "N/A";

            document.getElementById("ttsGeneration").textContent =
                data.tts.generation_avg !== null
                    ? `${data.tts.generation_avg.toFixed(2)} s`
                    : "N/A";

            // Average total response time
            console.log("STT:", data.stt.total_avg);
            console.log("LLM:", data.llm.total_avg);
            console.log("TTS:", data.tts.generation_avg);
            if (
                data.stt.total_avg !== null &&
                data.llm.total_avg !== null &&
                data.tts.generation_avg !== null
            ) {
                const stt = data.stt.total_avg;
                const llm = data.llm.total_avg;
                const tts = data.tts.generation_avg;

                const total = stt + llm + tts;

                document.getElementById("averageResponseTime").innerHTML =
                    `${total.toFixed(2)}<small>s</small>`;
                // Dynamically distribute the colored segments
                const latencySegments = [
                    { selector: ".latency-stt", value: stt },
                    { selector: ".latency-llm", value: llm },
                    { selector: ".latency-tts", value: tts }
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
                        "flex-basis",
                        `${percentage}%`,
                        "important"
                    );
                });
                const highestLatency = Math.max(stt, llm, tts);

                const performanceNote = document.getElementById("performanceNote");

                if (highestLatency === stt) {
                    performanceNote.textContent =
                        "Speech recognition took longer than the other stages. Background noise or unclear speech may have affected transcription time.";
                }
                else if (highestLatency === llm) {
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
                `${BACKEND_URL}/api/customers`,
                {
                    credentials: "include",
                }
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
                `${BACKEND_URL}/api/customers`,
                {
                    credentials: "include",
                }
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

    document.getElementById("logoutBtn")?.addEventListener("click", () => {
        window.logoutAdmin();
    });

    const outcomeRadios = document.querySelectorAll('input[name="callOutcome"]');

    const promiseDetails = document.querySelector(".promise-details");
    const callbackFields = document.querySelectorAll(".callback-field");
    const saveOutcomeBtn = document.getElementById("saveOutcomeBtn");
    const paidFields = document.querySelectorAll(".paid-field");



    function updateOutcomeFields() {
        const selectedOutcome = document.querySelector(
            'input[name="callOutcome"]:checked'
        )?.value;

        const promiseDateField = document.getElementById("promiseDate").closest(".promise-field");
        const promiseAmountField = document.getElementById("promiseAmount").closest(".promise-field");

        const showPromise = selectedOutcome === "promise_to_pay";
        const showCallback = selectedOutcome === "callback_requested";
        const showPaid = selectedOutcome === "paid_during_call";

        // Show parent container whenever any details are required
        promiseDetails.style.display =
            showPromise || showCallback || showPaid ? "grid" : "none";

        // Promise fields
        promiseDateField.style.display = showPromise ? "block" : "none";
        promiseAmountField.style.display = showPromise ? "block" : "none";

        // Callback fields
        callbackFields.forEach(field => {
            field.style.display = showCallback ? "block" : "none";
        });

        // Paid amount field
        paidFields.forEach(field => {
            field.style.display = showPaid ? "block" : "none";
        });
    }

    

    outcomeRadios.forEach(radio => {
        radio.addEventListener("change", () => {

            // Update selected class
            document.querySelectorAll(".outcome-option").forEach(option => {
                option.classList.remove("selected");
            });

            radio.closest(".outcome-option").classList.add("selected");

            // Update visible fields
            updateOutcomeFields();
        });
    });

    saveOutcomeBtn.addEventListener("click", async () => {

        const selectedOutcome = document.querySelector(
            'input[name="callOutcome"]:checked'
        )?.value;

        console.log("Selected outcome:", selectedOutcome);
        const promiseDate = document.getElementById("promiseDate").value;
        const promiseAmount = document.getElementById("promiseAmount").value;

        const callbackDate = document.getElementById("callbackDate").value;
        const callbackTime = document.getElementById("callbackTime").value;

        const outcomeAmount = document.getElementById("outcomeAmount").value;

        let payload = {
            outcome: selectedOutcome
        };

        if (selectedOutcome === "promise_to_pay") {
            payload.promise_date = promiseDate;
            payload.promise_amount = Number(promiseAmount);

        } else if (selectedOutcome === "callback_requested") {
            payload.callback_date = callbackDate;
            payload.callback_time = callbackTime;

        } else if (selectedOutcome === "paid_during_call") {
            payload.outcome_amount = Number(outcomeAmount);
        }

        console.log("Payload to send:", payload);
        
        try {
            const response = await fetch(
                `${BACKEND_URL}/api/calls/${callId}/outcome`,
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json"
                    },
                    credentials: "include",
                    body: JSON.stringify(payload)
                }
            );

            const data = await response.json();

            if (!response.ok) {
                throw new Error(data.detail || "Failed to save call outcome");
            }

            console.log("Outcome saved successfully:", data);
            alert("Call outcome saved successfully!");

        } catch (error) {
            console.error("Error saving call outcome:", error);
            alert(error.message);
        }

    });

    updateOutcomeFields();
    

});
