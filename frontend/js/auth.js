(() => {

    // STEP 1: Determine backend URL
   const BACKEND_URL =
    window.location.hostname === "localhost" ||
    window.location.hostname === "127.0.0.1"
        ? "http://127.0.0.1:8000"
        : "https://payment-collection-agent-1.onrender.com";


    // STEP 2: Create a reusable authentication function
    window.checkAdminAuth = async function () {

        try {

            // STEP 3: Ask backend whether admin is authenticated
            const response = await fetch(
                `${BACKEND_URL}/api/check-auth`,
                {
                    method: "GET",
                    credentials: "include"
                }
            );

            // STEP 4: If authentication fails
            if (!response.ok) {

                window.location.href = "login.html";

                return false;
            }

            // STEP 5: Authentication successful
            return true;

        } catch (error) {

            console.error("Authentication error:", error);

            window.location.href = "login.html";

            return false;
        }
    };
    
    window.logoutAdmin = async function () {
        try {
            const response = await fetch(
                `${BACKEND_URL}/api/logout`,
                {
                    method: "POST",
                    credentials: "include"
                }
            );

            if (!response.ok) {
                throw new Error("Logout failed");
            }

            window.location.href = "login.html";

        } catch (error) {
            console.error("Logout error:", error);
            alert("Unable to logout. Please try again.");
        }
    };

})();