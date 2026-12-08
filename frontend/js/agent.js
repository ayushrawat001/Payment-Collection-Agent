let audioSocket;
let audioContext;
let stream;
let source;
let processorNode;
let callId = null;
let conversationMessages = [];
let currentCustomer = null;

// for complete audio recording 
let recordingAudioContext = null;
let recordingDestination = null;
let recordingPlayerSource = null;
let recordingMicSource = null;
let callRecorder = null;
let recordedAudioChunks = [];
let callRecordingBlob = null;

const BACKEND_URL = window.location.hostname === "localhost" ||
                    window.location.hostname === "127.0.0.1"
    ? "http://127.0.0.1:8000"
    : "https://payment-collection-agent-1.onrender.com";


let statusElement;
let startBtn;
let stopBtn;
let player;
let transcript;
let showEnglishBtn;
let muteBtn;

let isMuted = false;

// Get customer ID from the URL
const params = new URLSearchParams(window.location.search);
const cust_id = params.get("cust_id");

function getCustomerInitials(name) {

    const parts = String(name || "")
        .trim()
        .split(/\s+/)
        .filter(Boolean);

    return parts
        .slice(0, 2)
        .map(part => part.charAt(0).toUpperCase())
        .join("") || "?";

}

// Fetch selected customer details
async function loadCustomer() {
    try {
        if (!cust_id) {
            throw new Error("No customer ID was provided.");
        }

        const response = await fetch(
            `${BACKEND_URL}/api/customers/${encodeURIComponent(cust_id)}`,
            {
                credentials : "include"
            }
        );

        const customer = await response.json();

        if (!response.ok) {
            throw new Error(
                customer.detail || "Could not load customer."
            );
        }
        currentCustomer = customer
        
        // Calculate overdue percentage
        const outstanding = Number(customer.outstanding) || 0;
        const overdue = Number(customer.overdue_amt) || 0;

        const overduePercentage = outstanding > 0
            ? Math.min((overdue / outstanding) * 100, 100)
            : 0;

        // Update progress bar
        document.getElementById("overdueProgress").style.width =
            `${overduePercentage}%`;

        // Update percentage text
        document.getElementById("overduePercentage").textContent =
            `${Math.round(overduePercentage)}% of balance is overdue`;

        document.getElementById("customerName").textContent =
            customer.name;

        document.getElementById("customerId").textContent =
            "Customer ID: " + customer.id;

        document.getElementById("customerProduct").textContent =
            customer.product;

        document.getElementById("customerOutstanding").textContent =
                "₹"+ customer.outstanding.toLocaleString("en-IN");

        document.getElementById("customerOverdue").textContent =
            "₹" + customer.overdue_amt.toLocaleString("en-IN");
        document.getElementById("customerBreadcrumb").textContent =
            customer.name;
        document.getElementById("customerAvatar").textContent = 
            getCustomerInitials(customer.name);
        

    } catch (error) {
        document.getElementById("customerName").textContent =
            "Customer could not be loaded.";

        statusElement.textContent = error.message;
        startBtn.disabled = true;

        console.error(error);
    }
}


// LIVE CALL TIMER

let callSeconds = 0;
let callTimerInterval = null;

function startCallTimer() {
    clearInterval(callTimerInterval);

    callSeconds = 0;
    updateCallTimer();

    callTimerInterval = setInterval(() => {
        callSeconds++;
        updateCallTimer();
    }, 1000);
}

function updateCallTimer() {
    const minutes = Math.floor(callSeconds / 60);
    const seconds = callSeconds % 60;

    document.getElementById("callTimer").textContent =
        `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function stopCallTimer() {
    clearInterval(callTimerInterval);
    callTimerInterval = null;
}

// Start recording


async function startRecording() {
    try {
        stream = await navigator.mediaDevices.getUserMedia({
            audio:{
                echoCancellation : true,
                noiseSuppression : true,
                autoGainControl : true
            }
        });

        // Initialize the recording AudioContext only once
        if (!recordingAudioContext) {

            recordingAudioContext = new AudioContext();

            recordingDestination =
                recordingAudioContext.createMediaStreamDestination();

            // Connect the agent audio player
            recordingPlayerSource =
                recordingAudioContext.createMediaElementSource(player);

            // Keep agent audio audible through the speakers
            recordingPlayerSource.connect(
                recordingAudioContext.destination
            );

            // Also send agent audio into the recording mixer
            recordingPlayerSource.connect(
                recordingDestination
            );
        }

        // Make sure the recording context is active
        await recordingAudioContext.resume();

        // Connect the customer's microphone to the recording mixer
        recordingMicSource =
            recordingAudioContext.createMediaStreamSource(stream);

        recordingMicSource.connect(recordingDestination);

        // Reset recording data for a new call
        recordedAudioChunks = [];
        callRecordingBlob = null;

        // Check MediaRecorder support
        if (!window.MediaRecorder) {
            throw new Error("MediaRecorder is not supported.");
        }

        // Select a supported recording format
        const preferredMimeType = "audio/webm;codecs=opus";

        const recorderOptions = MediaRecorder.isTypeSupported(
            preferredMimeType
        )
            ? { mimeType: preferredMimeType }
            : undefined;

        // Create MediaRecorder
        callRecorder = recorderOptions
            ? new MediaRecorder(recordingDestination.stream, recorderOptions)
            : new MediaRecorder(recordingDestination.stream);

        // Collect recorded audio chunks
        callRecorder.ondataavailable = (event) => {

            if (event.data && event.data.size > 0) {
                recordedAudioChunks.push(event.data);
            }
        };

        // Combine chunks after recording stops
        callRecorder.onstop = () => {

            callRecordingBlob = new Blob(
                recordedAudioChunks,
                {
                    type: callRecorder.mimeType
                }
            );
        };

        // Start recording
        callRecorder.start(1000);

        audioContext = new AudioContext({
            sampleRate: 16000
        });

        await audioContext.resume();

        await audioContext.audioWorklet.addModule("/pcm-processor.js");

        source = audioContext.createMediaStreamSource(stream);

        const wsProtocol =BACKEND_URL.startsWith("https:") ? "wss:" : "ws:";

        const backendHost = new URL(BACKEND_URL).host;
        audioSocket = new WebSocket(
            `${wsProtocol}//${backendHost}/ws/audio?cust_id=${encodeURIComponent(cust_id)}`
        );
        audioSocket.binaryType = "arraybuffer";
        audioSocket.onmessage = async (event) => {

            // 1. Handle binary MP3 audio chunks
            if (event.data instanceof ArrayBuffer) {
                receiveAudioChunk(event.data);
                return;
            }

            // 2. Handle JSON messages
            if (event.data === "chunk_received") {
                return;
            }

            const result = JSON.parse(event.data);

            // Call started
            if (result.type === "call_started") {
                callId = result.call_id;
                return;
            }

            // Customer transcript
            if (result.type === "customer_transcript") {
                addMessage("customer", result.transcript);
                return;
            }

            // Customer interrupts the agent
            if (result.type === "speech_started") {
                resetStreamPlayback();
                player.pause();
                player.currentTime = 0;
                return;
            }

            // 3. Streaming response completed
            if (result.type === "agent_audio_end") {
                streamEnded = true;
                playNextChunk();
                return;
            }

            // Streaming error
            if (result.type === "agent_audio_error") {
                console.error("TTS streaming failed.");
                return;
            }

            // 4. Normal LLM response
            if (result.type === "agent_response") {

                if (result.transcript) {
                    addMessage("customer", result.transcript);
                }

                addMessage("agent", result.answer);

                // Prepare a fresh MediaSource for this response
                startStreamPlayback();
                return;
            }

            // 5. Opening greeting and identity confirmation
            if (result.type === "agent_message") {

                if (!result.answer || !result.audio_base64) {
                    return;
                }

                addMessage("agent", result.answer);

                const binary = atob(result.audio_base64);

                const bytes = Uint8Array.from(
                    binary,
                    character => character.charCodeAt(0)
                );

                const responseBlob = new Blob([bytes], {
                    type: result.audio_mime_type
                });

                player.src = URL.createObjectURL(responseBlob);

                try {
                    await player.play();
                } catch (error) {
                    if (error.name !== "AbortError") {
                        console.error("Agent audio playback error:", error);
                    }
                }
                return;
            }
        };
        
        await new Promise((resolve, reject) => {

            if (audioSocket.readyState === WebSocket.OPEN) {
                resolve();
                return;
            }

            const handleOpen = () => {
                cleanup();
                resolve();
            };

            const handleError = () => {
                cleanup();
                reject(new Error("WebSocket connection failed."));
            };

            const handleClose = (event) => {
                cleanup();
                reject(new Error(
                    `WebSocket closed: ${event.code} ${event.reason}`
                ));
            };

            const cleanup = () => {
                audioSocket.removeEventListener("open", handleOpen);
                audioSocket.removeEventListener("error", handleError);
                audioSocket.removeEventListener("close", handleClose);
            };

            audioSocket.addEventListener("open", handleOpen);
            audioSocket.addEventListener("error", handleError);
            audioSocket.addEventListener("close", handleClose);
        });

        processorNode = new AudioWorkletNode(
            audioContext,
            "pcm-processor"
        );

        source.connect(processorNode);
        startCallTimer();

        document.getElementById("waveform").classList.add("active");
        processorNode.port.onmessage = (event) => {
            const pcmSamples = event.data;
            const pcm16 = new Int16Array(pcmSamples.length);    

            for (let i = 0; i < pcmSamples.length; i++) {
                const sample = Math.max(-1, Math.min(1, pcmSamples[i]));

                pcm16[i] = sample < 0
                    ? sample * 32768
                    : sample * 32767;
            }

            if (audioSocket && audioSocket.readyState === WebSocket.OPEN) {
                audioSocket.send(pcm16.buffer);
            }
        };

        let mediaSource = null;
        let sourceBuffer = null;
        let audioQueue = [];
        let streamEnded = false;
        let streamGeneration = 0;
        let currentObjectUrl = null;

        function resetStreamPlayback() {
            streamGeneration++;

            audioQueue = [];
            streamEnded = false;
            sourceBuffer = null;
            mediaSource = null;

            player.pause();
            player.removeAttribute("src");
            player.load();

            if (currentObjectUrl) {
                URL.revokeObjectURL(currentObjectUrl);
                currentObjectUrl = null;
            }
        }

        function startStreamPlayback() {
            resetStreamPlayback();

            const generation = streamGeneration;

            if (!MediaSource.isTypeSupported("audio/mpeg")) {
                console.error("MP3 MediaSource playback is not supported.");
                return;
            }

            mediaSource = new MediaSource();

            currentObjectUrl = URL.createObjectURL(mediaSource);
            player.src = currentObjectUrl;

            mediaSource.addEventListener("sourceopen", () => {
                if (generation !== streamGeneration) return;

                sourceBuffer = mediaSource.addSourceBuffer("audio/mpeg");
                sourceBuffer.mode = "sequence";

                sourceBuffer.addEventListener("updateend", () => {

                    // Start playback when audio data becomes available
                    if (player.paused && player.readyState >= 2) {
                        player.play().catch(error => {
                            console.error("Audio playback error:", error);
                        });
                    }

                    playNextChunk();
                });

                playNextChunk();
            });
        }

        function playNextChunk() {
            if (!sourceBuffer || sourceBuffer.updating) return;

            if (audioQueue.length > 0) {
                const chunk = audioQueue.shift();

                sourceBuffer.appendBuffer(chunk);
            }
            else if (
                streamEnded &&
                mediaSource &&
                mediaSource.readyState === "open"
            ) {
                mediaSource.endOfStream();
            }
        }

        function receiveAudioChunk(chunk) {
            if (!mediaSource || mediaSource.readyState === "closed") return;

            audioQueue.push(chunk);
            playNextChunk();
        }                
        

        


        // Update call button visibility
        startBtn.hidden = true;
        muteBtn.hidden = false;
        stopBtn.hidden = false;

        muteBtn.disabled = false;
        isMuted = false;

        muteBtn.innerHTML =
            '<i class="fa-solid fa-microphone"></i> Mute';

        muteBtn.classList.remove("muted");

        // Update button states
        startBtn.disabled = true;
        stopBtn.disabled = false;

        // Update status
        statusElement.textContent = "Recording...";

    } catch (error) {
        statusElement.textContent = "Could not access microphone.";
        console.error(error);
    }
}


// Stop recording
async function stopRecording() {
    stopBtn.disabled = true;
    statusElement.textContent = "Ending call...";

    if (processorNode) {
        processorNode.disconnect();
    }

    if (source) {
        source.disconnect();
    }

    if (stream) {
        stream.getTracks().forEach(track => track.stop());
    }

    // Stop the complete call recording
    if (callRecorder && callRecorder.state !== "inactive") {
        await new Promise(resolve => {

        callRecorder.addEventListener(
            "stop",
            resolve,
            { once: true }
        );

        callRecorder.stop();
        });

    }

    // Upload completed call recording
    try {
        await uploadCallRecording();
    } catch (error) {
        console.error("Recording upload failed:", error);
        alert("Call ended, but recording upload failed.");
    }

    if (audioContext && audioContext.state !== "closed") {
        await audioContext.close();
    }

    if (audioSocket && audioSocket.readyState === WebSocket.OPEN) {
        audioSocket.send("end_of_audio");
        audioSocket.close();
    }

    player.pause();
    player.currentTime = 0;

    // Restore initial button visibility
    startBtn.hidden = false;
    muteBtn.hidden = true;
    stopBtn.hidden = true;

    // Restore button states
    startBtn.disabled = false;
    stopBtn.disabled = true;
    muteBtn.disabled = true;
    isMuted = false;
    muteBtn.classList.remove("muted");

    statusElement.textContent = "Call ended.";
    stopCallTimer();

    document.getElementById("waveform").classList.remove("active");

    document.getElementById("callTimer").textContent = "00:00";
    // Save call details before navigating
    const endedCallData = {
        callId: callId,
        customer: currentCustomer,
        duration: callSeconds,
        messages: conversationMessages
    };

    sessionStorage.setItem(
        "endedCallData",
        JSON.stringify(endedCallData)
    );

    isMuted = false;
    muteBtn.classList.remove("muted");
    // Navigate to call-ended page
    window.location.href =
        `/call-ended.html?cust_id=${encodeURIComponent(cust_id)}`;            
}

async function uploadCallRecording() {

    if (!callRecordingBlob || callRecordingBlob.size === 0) {
        throw new Error("No call recording available.");
    }

    if (!callId) {
        throw new Error("Call ID is missing.");
    }

    const formData = new FormData();

    formData.append(
        "recording",
        callRecordingBlob,
        "recording.webm"
    );

    formData.append("cust_id", cust_id);

    const response = await fetch(
        `${BACKEND_URL}/api/recordings/${encodeURIComponent(callId)}`,
        {
            method: "POST",
            credentials: "include",
            body: formData
        }
    );

    if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));

        throw new Error(
            errorData.detail || "Recording upload failed."
        );
    }

    const result = await response.json();



    return result;
}

function addMessage(role, text, englishText = "", intentTag = "") {
    conversationMessages.push({
        role: role,
        text: text,
        time: callSeconds
    });
    const message = document.createElement("div");
    message.className = `message ${role}-message`;

    // Message label
    const label = document.createElement("strong");
    label.textContent = role === "agent" ? "Agent" : "Customer";

    // Timestamp
    const timestamp = document.createElement("span");
    timestamp.className = "message-time";
    timestamp.textContent = new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit"
    });

    // Hindi message
    const content = document.createElement("p");
    content.textContent = text;

    message.append(label, timestamp, content);

    // Optional English translation
    if (englishText) {
        const translation = document.createElement("small");
        translation.className = "english-translation";
        translation.textContent = englishText;
        translation.hidden = true;
        message.appendChild(translation);
    }

    // Optional intent tag
    if (role === "customer" && intentTag) {
        const tag = document.createElement("span");
        tag.className = "intent-tag";
        tag.textContent = intentTag;
        message.appendChild(tag);
    }

    transcript.appendChild(message);
    transcript.scrollTop = transcript.scrollHeight;
}




// Return to dashboard
function goBack() {
    window.location.href = "/";
}

// MUTE / UNMUTE





document.addEventListener("DOMContentLoaded", async () => {

    // STEP 1: Check authentication
    const isAuthenticated = await window.checkAdminAuth();

    // STEP 2: Stop if authentication fails
    if (!isAuthenticated) {
        return;
    }

    // STEP 3: Initialize DOM elements
    statusElement = document.getElementById("status");
    startBtn = document.getElementById("startBtn");
    stopBtn = document.getElementById("stopBtn");
    player = document.getElementById("player");
    transcript = document.getElementById("transcript");
    showEnglishBtn = document.getElementById("showEnglishBtn");
    muteBtn = document.getElementById("muteBtn");

    isMuted = false;

    // STEP 4: Register your existing event listeners here

    // Mute/unmute event listener
    muteBtn.addEventListener("click", () => {
        if (!stream) return;

        const audioTrack = stream.getAudioTracks()[0];

        if (!audioTrack) return;

        isMuted = !isMuted;
        audioTrack.enabled = !isMuted;

        muteBtn.innerHTML = isMuted
            ? '<i class="fa-solid fa-microphone-slash"></i> Unmute'
            : '<i class="fa-solid fa-microphone"></i> Mute';

        muteBtn.classList.toggle("muted", isMuted);
    });
    
    showEnglishBtn.addEventListener("click", async () => {

    const isShowing = showEnglishBtn.dataset.showing === "true";

    const messages = [
        ...transcript.querySelectorAll(".message")
    ];

    // Hide existing translations
    if (isShowing) {
        messages.forEach(message => {
            const translation = message.querySelector(".english-translation");

            if (translation) {
                translation.hidden = true;
            }
        });

        showEnglishBtn.dataset.showing = "false";
        showEnglishBtn.textContent = "Show English";
        return;
    }

    try {
        showEnglishBtn.disabled = true;
        showEnglishBtn.textContent = "Translating...";

        // Find messages that have not been translated yet
        const untranslatedMessages = messages.filter(message =>
            !message.querySelector(".english-translation")
        );

        if (untranslatedMessages.length > 0) {

            const originalTexts = untranslatedMessages.map(message =>
                message.querySelector("p").textContent
            );

            const response = await fetch(
                `${BACKEND_URL}/api/translate`,
                {
                    method: "POST",
                    credentials:"include",
                    headers: {
                        "Content-Type": "application/json"
                    },
                    body: JSON.stringify({
                        messages: originalTexts
                    })
                }
            );

            if (!response.ok) {
                throw new Error("Translation request failed.");
            }

            const data = await response.json();

            untranslatedMessages.forEach((message, index) => {
                const translation = document.createElement("small");

                translation.className = "english-translation";
                translation.textContent = data.translations[index];

                message.appendChild(translation);
            });
        }

        // Display all translations
        messages.forEach(message => {
            const translation = message.querySelector(".english-translation");

            if (translation) {
                translation.hidden = false;
            }
        });

        showEnglishBtn.dataset.showing = "true";
        showEnglishBtn.textContent = "Hide English";

    } catch (error) {
        console.error("Translation error:", error);
        alert("Unable to translate the conversation.");

    } finally {
        showEnglishBtn.disabled = false;
    }
});

    document.getElementById("logoutBtn")?.addEventListener("click", () => {
        window.logoutAdmin();
    });

    // SCRIPT QUESTION COPY FUNCTIONALITY

    const scriptQuestions = document.querySelectorAll(".script-question");

    scriptQuestions.forEach(button => {

        button.addEventListener("click", async () => {

            const hindiQuestion = button.querySelector(
                ".question-content strong"
            ).textContent.trim();

            const copyIcon = button.querySelector(".copy-icon i");

            try {
                await navigator.clipboard.writeText(hindiQuestion);

                // Mark question as copied / used
                button.classList.add("copied");

                // Change copy icon to tick
                copyIcon.classList.remove("fa-copy");
                copyIcon.classList.add("fa-check");

            } catch (error) {
                console.error("Unable to copy question:", error);
            }

        });

    });

    // STEP 5: Load customer details
    loadCustomer();

});


