const BACKEND_URL =
    window.location.hostname === "localhost" ||
    window.location.hostname === "127.0.0.1"
        ? "http://127.0.0.1:8000"
        : "https://payment-collection-agent-1.onrender.com";


const loginForm = document.getElementById("loginForm");
const loginBtn = document.getElementById("loginBtn");
const errorMessage = document.getElementById("errorMessage");


loginForm.addEventListener("submit", async (e) => {
    e.preventDefault();

    const username = document.getElementById("username").value.trim();
    const password = document.getElementById("password").value;

    errorMessage.textContent = "";

    loginBtn.disabled = true;
    loginBtn.textContent = "Logging in...";

    try {
        const response = await fetch(`${BACKEND_URL}/api/login`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            credentials: "include",
            body: JSON.stringify({
                username: username,
                password: password
            })
        });

        const data = await response.json();

        if (response.ok && data.success) {
            window.location.href = "index.html";
        } else {
            errorMessage.textContent =
                data.detail || data.message || "Invalid username or password.";
        }

    } catch (error) {
        console.error("Login error:", error);
        errorMessage.textContent =
            "Unable to connect to the server. Please try again.";
    } finally {
        loginBtn.disabled = false;
        loginBtn.textContent = "Login";
    }
});
