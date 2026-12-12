// Built-in offline fallback dictionary: 8 categories x 54 clean single-word entries (3-12 letters, letters only)
const FALLBACK_WORDS = {
  Food: [
    'pizza', 'sushi', 'taco', 'pasta', 'burger', 'pancake', 'waffle', 'donut', 'ramen',
    'curry', 'steak', 'salmon', 'lobster', 'shrimp', 'avocado', 'mango', 'banana', 'cherry',
    'strawberry', 'blueberry', 'pineapple', 'watermelon', 'coconut', 'croissant', 'bagel',
    'pretzel', 'popcorn', 'nachos', 'burrito', 'lasagna', 'risotto', 'dumpling', 'falafel',
    'hummus', 'omelette', 'biscuit', 'muffin', 'cupcake', 'brownie', 'pudding', 'gelato',
    'espresso', 'smoothie', 'lemonade', 'sandwich', 'spaghetti', 'macaroni', 'meatball',
    'cheesecake', 'cinnamon', 'mushroom', 'broccoli', 'eggplant', 'pistachio'
  ],
  Animals: [
    'elephant', 'giraffe', 'penguin', 'dolphin', 'kangaroo', 'cheetah', 'leopard', 'panther',
    'tiger', 'gorilla', 'koala', 'panda', 'zebra', 'rhino', 'hippo', 'flamingo', 'pelican',
    'octopus', 'jellyfish', 'starfish', 'lobster', 'crab', 'turtle', 'crocodile', 'alligator',
    'chameleon', 'iguana', 'hedgehog', 'squirrel', 'raccoon', 'badger', 'otter', 'beaver',
    'platypus', 'walrus', 'narwhal', 'whale', 'shark', 'eagle', 'falcon', 'owl', 'peacock',
    'parrot', 'toucan', 'hummingbird', 'butterfly', 'dragonfly', 'scorpion', 'tarantula',
    'hamster', 'ferret', 'alpaca', 'camel', 'meerkat'
  ],
  Places: [
    'airport', 'library', 'museum', 'hospital', 'stadium', 'theater', 'bakery', 'aquarium',
    'volcano', 'glacier', 'canyon', 'desert', 'island', 'waterfall', 'forest', 'jungle',
    'meadow', 'harbor', 'lighthouse', 'castle', 'palace', 'pyramid', 'temple', 'cathedral',
    'bridge', 'tunnel', 'subway', 'station', 'campus', 'laboratory', 'observatory', 'planetarium',
    'greenhouse', 'vineyard', 'orchard', 'carnival', 'arcade', 'bowling', 'gymnasium', 'casino',
    'hotel', 'resort', 'campsite', 'mountain', 'valley', 'plateau', 'lagoon', 'savanna',
    'tundra', 'monastery', 'fortress', 'courtyard', 'boardwalk', 'marina'
  ],
  Movies: [
    'inception', 'titanic', 'avatar', 'gladiator', 'matrix', 'frozen', 'shrek', 'jaws',
    'alien', 'rocky', 'psycho', 'vertigo', 'interstellar', 'memento', 'casablanca',
    'godfather', 'ratatouille', 'coco', 'up', 'moana', 'aladdin', 'mulan', 'hercules',
    'pinocchio', 'cinderella', 'zootopia', 'encanto', 'tangled', 'brave', 'cars', 'wall',
    'beetlejuice', 'ghostbusters', 'terminator', 'predator', 'robocop', 'batman', 'superman',
    'spiderman', 'avengers', 'ironman', 'deadpool', 'wolverine', 'joker', 'dune', 'oppenheimer',
    'barbie', 'wicked', 'skyfall', 'goldfinger', 'scarface', 'goodfellas', 'parasite', 'whiplash'
  ].filter((w) => w.length >= 3 && w.length <= 12),
  Sports: [
    'soccer', 'football', 'baseball', 'basketball', 'tennis', 'volleyball', 'cricket', 'rugby',
    'hockey', 'golf', 'boxing', 'wrestling', 'fencing', 'archery', 'bowling', 'cycling',
    'swimming', 'diving', 'surfing', 'kayaking', 'rowing', 'sailing', 'skiing', 'snowboard',
    'skating', 'curling', 'gymnastics', 'marathon', 'sprint', 'hurdles', 'javelin', 'discus',
    'shotput', 'triathlon', 'badminton', 'squash', 'handball', 'lacrosse', 'softball',
    'polo', 'karate', 'judo', 'taekwondo', 'climbing', 'parkour', 'billiards', 'snooker',
    'darts', 'dodgeball', 'kickball', 'skateboarding', 'motocross', 'equestrian', 'bobsled'
  ].filter((w) => w.length >= 3 && w.length <= 12),
  Jobs: [
    'doctor', 'nurse', 'surgeon', 'dentist', 'pharmacist', 'teacher', 'professor', 'librarian',
    'architect', 'engineer', 'carpenter', 'plumber', 'electrician', 'mechanic', 'welder',
    'chef', 'baker', 'barista', 'waiter', 'butcher', 'pilot', 'astronaut', 'captain', 'sailor',
    'firefighter', 'detective', 'lawyer', 'judge', 'journalist', 'reporter', 'photographer',
    'painter', 'sculptor', 'musician', 'composer', 'director', 'actor', 'dancer', 'magician',
    'farmer', 'gardener', 'florist', 'veterinarian', 'scientist', 'chemist', 'biologist',
    'geologist', 'astronomer', 'accountant', 'banker', 'cashier', 'tailor', 'jeweler', 'barber'
  ],
  Countries: [
    'brazil', 'canada', 'mexico', 'argentina', 'chile', 'peru', 'colombia', 'france',
    'germany', 'italy', 'spain', 'portugal', 'greece', 'sweden', 'norway', 'finland',
    'denmark', 'iceland', 'ireland', 'scotland', 'poland', 'austria', 'switzerland', 'belgium',
    'netherlands', 'turkey', 'egypt', 'morocco', 'kenya', 'nigeria', 'ethiopia', 'ghana',
    'india', 'japan', 'china', 'korea', 'thailand', 'vietnam', 'indonesia', 'malaysia',
    'philippines', 'australia', 'zealand', 'russia', 'ukraine', 'romania', 'hungary',
    'croatia', 'israel', 'jordan', 'nepal', 'pakistan', 'singapore', 'cuba'
  ],
  Objects: [
    'umbrella', 'backpack', 'compass', 'lantern', 'telescope', 'microscope', 'binoculars',
    'camera', 'tripod', 'headphones', 'microphone', 'speaker', 'keyboard', 'monitor', 'laptop',
    'tablet', 'charger', 'battery', 'flashlight', 'candle', 'matches', 'lighter', 'scissors',
    'stapler', 'notebook', 'envelope', 'calendar', 'clipboard', 'calculator', 'thermometer',
    'hourglass', 'stopwatch', 'padlock', 'keychain', 'wallet', 'suitcase', 'briefcase',
    'cushion', 'blanket', 'pillow', 'mirror', 'toothbrush', 'hairbrush', 'sunglasses',
    'necklace', 'bracelet', 'trophy', 'medal', 'whistle', 'boomerang', 'frisbee', 'anchor',
    'hammer', 'wrench'
  ]
};

const CATEGORIES = Object.keys(FALLBACK_WORDS);

module.exports = {
  FALLBACK_WORDS,
  CATEGORIES
};
