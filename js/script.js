$(document).ready(function() {
    // Smooth scroll for navigation links and buttons
    $('.smooth-scroll, .nav-link').on('click', function(e) {
        var target = $(this).data('target') || $(this).attr('href');
        
        if (target && target.startsWith('#')) {
            e.preventDefault();
            var targetElement = $(target);
            
            if (targetElement.length) {
                $('html, body').animate({
                    scrollTop: targetElement.offset().top - 80
                }, 800);
            }
        }
    });

    // Smooth scroll for "Записаться на курс" link to tariffs
    $('a[href="#tariffs"]').on('click', function(e) {
        e.preventDefault();
        var targetElement = $('#tariffs');
        
        if (targetElement.length) {
            $('html, body').animate({
                scrollTop: targetElement.offset().top - 80
            }, 800);
        }
    });

    // Toggle paints list
    $('.toggle-paints').on('click', function() {
        var paintsList = $(this).siblings('.paints-list');
        paintsList.slideToggle(300);
        
        if (paintsList.is(':visible')) {
            $(this).text('СКРЫТЬ СПИСОК');
        } else {
            $(this).text('СПИСОК КРАСОК');
        }
    });

    // FAQ Accordion
    $('.faq-question').on('click', function() {
        var faqItem = $(this).parent('.faq-item');
        var faqAnswer = faqItem.find('.faq-answer');
        var icon = $(this).find('i');
        
        // Close all other FAQ items
        $('.faq-item').not(faqItem).find('.faq-answer').removeClass('active').slideUp(300);
        $('.faq-item').not(faqItem).find('.faq-question i').removeClass('fa-chevron-up').addClass('fa-chevron-right');
        
        // Toggle current FAQ item
        if (faqAnswer.hasClass('active')) {
            faqAnswer.removeClass('active').slideUp(300);
            icon.removeClass('fa-chevron-up').addClass('fa-chevron-right');
        } else {
            faqAnswer.addClass('active').slideDown(300);
            icon.removeClass('fa-chevron-right').addClass('fa-chevron-up');
        }
    });

    // Currency conversion (Exchange rate: 70 rubles = 1 dollar)
    var exchangeRate = 70;
    var currentCurrency = 'RUB';
    
    $('.payment-icon').on('click', function() {
        var currency = $(this).text().trim();
        
        // Remove active class from all icons
        $('.payment-icon').removeClass('active');
        
        // Add active class to clicked icon
        $(this).addClass('active');
        
        // Convert prices
        if (currency === '$') {
            convertToDollars();
            currentCurrency = 'USD';
        } else if (currency === '€') {
            convertToEuros();
            currentCurrency = 'EUR';
        } else if (currency === '₴') {
            convertToHryvnia();
            currentCurrency = 'UAH';
        } else {
            convertToRubles();
            currentCurrency = 'RUB';
        }
    });

    function convertToDollars() {
        $('.current-price').each(function() {
            var rubPrice = parseInt($(this).data('rub'));
            var dollarPrice = (rubPrice / exchangeRate).toFixed(2);
            $(this).text('$' + dollarPrice);
        });
    }

    function convertToEuros() {
        // Assuming 1 EUR = 75 RUB (approximate)
        var euroRate = 75;
        $('.current-price').each(function() {
            var rubPrice = parseInt($(this).data('rub'));
            var euroPrice = (rubPrice / euroRate).toFixed(2);
            $(this).text('€' + euroPrice);
        });
    }

    function convertToHryvnia() {
        // Assuming 1 UAH = 2.5 RUB (approximate)
        var hryvniaRate = 2.5;
        $('.current-price').each(function() {
            var rubPrice = parseInt($(this).data('rub'));
            var hryvniaPrice = (rubPrice / hryvniaRate).toFixed(2);
            $(this).text(hryvniaPrice + ' ₴');
        });
    }

    function convertToRubles() {
        $('.current-price').each(function() {
            var rubPrice = parseInt($(this).data('rub'));
            $(this).text(rubPrice.toLocaleString('ru-RU') + ' ₽');
        });
    }

    // Navbar scroll effect
    $(window).scroll(function() {
        if ($(window).scrollTop() > 50) {
            $('.header').addClass('scrolled');
        } else {
            $('.header').removeClass('scrolled');
        }
    });

    // Close mobile menu when clicking on a link
    $('.navbar-nav .nav-link').on('click', function() {
        if ($(window).width() < 992) {
            $('.navbar-collapse').collapse('hide');
        }
    });
});

